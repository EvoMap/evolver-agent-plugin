import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createModelQueue } from '../../lib/channels/relay/model-queue.js';
import { createRelay } from '../../lib/channels/relay/server.js';
import claudeCode from '../../hosts/claude-code/profile.js';
import { PROMPT } from '../app/memory-ports.js';
import { fakeProxy } from '../helpers/fake-proxy.js';

const RELAY = fileURLToPath(new URL('../../bin/relay.mjs', import.meta.url));

async function started(t, { delays, assets, ...hub } = {}) {
  const proxy = await fakeProxy({ delays, ...(assets && { assets }), ...hub });
  const relay = createRelay({ profile: claudeCode, env: proxy.env });
  const port = await relay.listen();
  t.after(() => {
    relay.close();
    proxy.close();
  });
  const post = async (path, body = {}, token = relay.token) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { post, proxy, port, relay };
}

test('the relay answers only the module holding its token, on the routes it serves, and survives a bad body', async (t) => {
  const { post, port, relay } = await started(t);
  assert.equal((await post('/model/next', { waitMs: 10 }, 'wrong')).status, 401);
  assert.equal((await post('/nowhere')).status, 404);
  const bad = await fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: { Authorization: `Bearer ${relay.token}` }, body: '{not json' });
  assert.equal(bad.status, 500);
  assert.deepEqual((await post('/model/next', { waitMs: 10 })).body, null);
});

test('a turn\'s recall answers later, by id; the strategy is joined to its turn once, while it is open', async (t) => {
  const { post } = await started(t);
  const turn = { session_id: 's1', cwd: '/proj', turn_id: 't1', text: PROMPT, origin: { kind: 'composer' } };
  const { body: answer } = await post('/event', { hostEvent: 'turn.start', payload: turn });
  assert.equal(answer.append, undefined);
  assert.equal(answer.status, '⟳ recalling an EvoMap strategy…');
  const { body: landed } = await post('/late', { id: answer.late, withStatus: true });
  assert.match(landed.text, /^\[Evolution Memory\] Fix flaky Redis connection retries/);
  assert.match(landed.status, /^✓ injected "Fix flaky Redis connection retr…"$/);
  assert.deepEqual((await post('/late/join', { id: landed.id })).body, { joined: true });
  assert.deepEqual((await post('/late/join', { id: landed.id })).body, { joined: false });
  assert.deepEqual((await post('/event', { hostEvent: 'no.such.event', payload: turn })).body, {});
});

test('a recall that injects nothing still answers what it decided; a turn nobody typed for sets no status', async (t) => {
  const { post } = await started(t, { assets: [] });
  const typed = { session_id: 's2', cwd: '/proj', turn_id: 't1', text: 'translate the release notes into Japanese please', origin: { kind: 'composer' } };
  const { body: answer } = await post('/event', { hostEvent: 'turn.start', payload: typed });
  const { body: late } = await post('/late', { id: answer.late, withStatus: true });
  assert.deepEqual(late, { status: '○ no EvoMap strategy fits this prompt' });
  const { body: older } = await post('/event', { hostEvent: 'turn.start', payload: { ...typed, turn_id: 't1b' } });
  assert.equal((await post('/late', { id: older.late })).body, null, 'a module older than the status line gets only a strategy, as before');
  const notification = { session_id: 's2', cwd: '/proj', turn_id: 't2', text: '<task-notification>done</task-notification>', origin: { kind: 'task-notification' } };
  const { body: quiet } = await post('/event', { hostEvent: 'turn.start', payload: notification });
  assert.equal(quiet.status, undefined);
  if (quiet.late) assert.equal((await post('/late', { id: quiet.late })).body, null);
});

test('a model request waits for the module, which answers it by id; an abandoned one is withdrawn', async () => {
  const queue = createModelQueue();
  const completion = queue.port.complete('claude-haiku-5-5', 'distill this', new AbortController().signal);
  const request = await queue.next(1_000);
  assert.deepEqual([request.model, request.prompt], ['claude-haiku-5-5', 'distill this']);
  assert.equal(queue.answer({ id: request.id, text: '{"methods":[],"reason":"nothing"}', usage: { input_tokens: 9 } }), true);
  assert.deepEqual(await completion, { answer: '{"methods":[],"reason":"nothing"}', usage: { input_tokens: 9 } });

  const stop = new AbortController();
  const abandoned = queue.port.complete('m', 'p', stop.signal);
  stop.abort(new Error('cancelled'));
  await assert.rejects(abandoned, /cancelled/);
  assert.equal(await queue.next(20), null);
  const failed = queue.port.complete('m', 'p', new AbortController().signal);
  queue.answer({ id: (await queue.next(1_000)).id, error: 'api-error' });
  await assert.rejects(failed, /api-error/);
});

test('the relay process serves only a relayed agent', () => {
  const refused = spawnSync(process.execPath, [RELAY, 'cursor'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /"cursor" is not a relayed agent/);
});

test('a recalled-for turn that reported no strategy ends with a notice of what its recall did', async (t) => {
  const { post } = await started(t, { assets: [] });
  const turn = { session_id: 's3', cwd: '/proj', turn_id: 't1', text: 'translate the release notes into Japanese please', origin: { kind: 'composer' } };
  const { body: answer } = await post('/event', { hostEvent: 'turn.start', payload: turn });
  await post('/late', { id: answer.late, withStatus: true });
  const { body: ended } = await post('/event', { hostEvent: 'turn.complete', payload: { ...turn, reason: 'answer', answer: 'done' } });
  assert.equal(ended.text, 'Evolver · ○ no EvoMap strategy fits this prompt');
  const { body: again } = await post('/event', { hostEvent: 'turn.complete', payload: { ...turn, reason: 'answer', answer: 'done' } });
  assert.equal(again.text, undefined, 'a turn ends with its notice once');
});

test('turns of two sessions that share a turn id each end with their own notice', async (t) => {
  const { post } = await started(t, { assets: [] });
  const turnOf = (session_id, text) => ({ session_id, cwd: '/proj', turn_id: 't1', text, origin: { kind: 'composer' } });
  const first = turnOf('s4', 'translate the release notes into Japanese please');
  const second = turnOf('s5', 'hi');
  const { body: firstStart } = await post('/event', { hostEvent: 'turn.start', payload: first });
  await post('/late', { id: firstStart.late, withStatus: true });
  const { body: secondStart } = await post('/event', { hostEvent: 'turn.start', payload: second });
  if (secondStart.late) await post('/late', { id: secondStart.late, withStatus: true });
  const { body: secondEnd } = await post('/event', { hostEvent: 'turn.complete', payload: { ...second, reason: 'answer', answer: 'ok' } });
  const { body: firstEnd } = await post('/event', { hostEvent: 'turn.complete', payload: { ...first, reason: 'answer', answer: 'done' } });
  assert.equal(firstEnd.text, 'Evolver · ○ no EvoMap strategy fits this prompt');
  assert.notEqual(secondEnd.text, firstEnd.text);
});

test('on a PrivateHub the relay asks the module\'s model to choose while a turn\'s recall is late, and tells its choice', async (t) => {
  const summary = { asset_id: `sha256:${'b'.repeat(64)}`, title: 'gene_repair', summary: 'Bound the redis retries' };
  const { post } = await started(t, { assets: [summary], stepAssets: [{ ...summary, strategy: ['Set maxRetriesPerRequest to null'] }], status: { running: true, hub_source: 'phub_active' } });
  const turn = { session_id: 's6', cwd: '/proj', turn_id: 't1', text: PROMPT, origin: { kind: 'composer' } };
  const { body: answer } = await post('/event', { hostEvent: 'turn.start', payload: turn });
  const landing = post('/late', { id: answer.late, withStatus: true });
  const { body: request } = await post('/model/next', { waitMs: 5_000 });
  assert.equal(request.model, 'haiku');
  assert.match(request.prompt, /1\. Bound the redis retries/);
  await post('/model/answer', { id: request.id, text: '{"choice":1,"reason":"same retries"}' });
  const { body: landed } = await landing;
  assert.match(landed.text, /1\. Set maxRetriesPerRequest to null/);
  assert.equal(landed.status, '✓ injected "Bound the redis retries" · chosen from 1 · same retries');
});
