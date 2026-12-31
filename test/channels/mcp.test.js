import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { PROMPT } from '../app/memory-ports.js';
import { DRAFTED, METHOD_ANSWER, METHOD_TITLE } from '../app/work-turns.js';
import { installFakeEvolver } from '../helpers/fake-evolver.js';
import { closeProxyWhenSettled, fakeProxy } from '../helpers/fake-proxy.js';

const SERVER = fileURLToPath(new URL('../../bin/mcp.mjs', import.meta.url));
let proxy;
before(async () => {
  proxy = await fakeProxy({ distillAnswer: {
    ok: true, status: 'draft', distill_id: 'd'.repeat(16), quality: { ok: true },
    gene: DRAFTED.gene,
    capsule: DRAFTED.capsule,
  } });
});
after(() => closeProxyWhenSettled(proxy));

async function connected(t, env = {}) {
  const client = new Client({ name: 'evolver-test-client', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, 'mcp-generic'], env: { ...proxy.env, ...env }, stderr: 'pipe' }));
  t.after(() => client.close());
  return client;
}

const textOf = (result) => result.content.map((part) => part.text).join('\n');
const turnIdOf = (text) => /turn_id: (\S+)/.exec(text)?.[1];
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });

test('an official MCP client sees exactly the seven Evolver tools', async (t) => {
  const { tools } = await (await connected(t)).listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ['evolver_distill', 'evolver_drafts', 'evolver_login', 'evolver_recall', 'evolver_report', 'evolver_search', 'evolver_status']);
});

test('a recalled turn that fixed an error is reported under its turn_id, agent-reported, and its point becomes a draft', async (t) => {
  const client = await connected(t);
  const recalled = textOf(await call(client, 'evolver_recall', { task: PROMPT }));
  assert.match(recalled, /Apply them where they fit\./);
  const turnId = turnIdOf(recalled);
  const checks = [{ command: 'npm test', exit: 1 }, { command: 'npm test', exit: 0 }];
  const reported = textOf(await call(client, 'evolver_report', { turn_id: turnId, outcome: 'success', summary: 'Fixed the retries.', checks, files: ['lib/redis.js'] }));
  const writtenFor = /written_for "(v2-[A-Za-z0-9_-]{43})"/.exec(reported)?.[1];
  assert.ok(writtenFor);
  assert.match(textOf(await call(client, 'evolver_distill', { written_for: 'wrong-reference', gene: JSON.parse(METHOD_ANSWER) })), /changed after this answer was asked for/);
  const legacy = await call(client, 'evolver_distill', { written_for: 123, gene: JSON.parse(METHOD_ANSWER) });
  assert.equal(legacy.isError, true);
  assert.match(textOf(legacy), /written_for/);
  assert.ok(textOf(await call(client, 'evolver_distill', { written_for: writtenFor, gene: JSON.parse(METHOD_ANSWER) })).includes(`Distilled "${METHOD_TITLE}" into a draft`));
  assert.ok(textOf(await call(client, 'evolver_drafts')).includes(METHOD_TITLE));
  for (const args of ['publish 1', 'discard 1']) {
    const refused = await call(client, 'evolver_drafts', { args });
    assert.equal(refused.isError, true);
    assert.match(textOf(refused), /Draft changes require a direct command/);
  }
  assert.ok(textOf(await call(client, 'evolver_drafts')).includes(METHOD_TITLE));
  assert.ok(!proxy.requests.some(({ path }) => path.startsWith('/asset/submit')));
  const delivered = () => proxy.requests.find((request) => request.path === '/asset/reuse-result')?.body;
  for (let tries = 0; tries < 50 && !delivered(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([delivered().evidence.tier, delivered().evidence.reported_by], ['none', 'agent']);
});

test('a report that names no open turn reports nothing', async (t) => {
  const client = await connected(t);
  const first = turnIdOf(textOf(await call(client, 'evolver_recall', { task: PROMPT })));
  await call(client, 'evolver_recall', { task: 'now document the redis retry settings in the readme' });
  assert.match(textOf(await call(client, 'evolver_report', { turn_id: first, outcome: 'success', summary: 'x' })), /^Not reported: no task with this turn_id is open/);
});

test('a malformed call is refused by the schema, and a search with no hit is no error', async (t) => {
  const client = await connected(t);
  assert.equal((await call(client, 'evolver_report', { outcome: 'maybe' })).isError, true);
  const none = await call(client, 'evolver_search', { query: 'zzzz qqqq unrelated words' });
  assert.notEqual(none.isError, true);
});

// Node 22 holds a process that ever called fetch for about 3 s after process.exit, so the test times the session
// end the server writes, not the exit.
test('a closing client ends the session at once, even while a call still waits on the Proxy', async (t) => {
  const slow = await fakeProxy({ delays: { '/asset/fetch': 30_000 } });
  t.after(() => slow.close());
  const client = await connected(t, slow.env);
  const recall = call(client, 'evolver_recall', { task: PROMPT }).catch(() => null);
  for (let tries = 0; tries < 100 && !slow.requests.some((request) => request.path === '/asset/fetch'); tries += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  const state = join(slow.env.HOME, '.evolver', 'state');
  const isEnded = () => readdirSync(state).filter((name) => /^mcp-generic-session-.*\.json$/.test(name))
    .some((name) => JSON.parse(readFileSync(join(state, name), 'utf8')).open === false);
  const closing = Date.now();
  const closed = client.close();
  while (!isEnded() && Date.now() - closing < 1_500) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(isEnded(), `no session end within ${Date.now() - closing} ms`);
  await closed;
  await recall;
});

test('closing the connection ends the session: what it left is written for the next start', async (t) => {
  const client = await connected(t);
  await call(client, 'evolver_recall', { task: PROMPT });
  await client.close();
  const state = join(proxy.env.HOME, '.evolver', 'state');
  for (let tries = 0; tries < 50 && !readdirSync(state).includes('mcp-generic-reports-queue.jsonl'); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const queued = readFileSync(join(state, 'mcp-generic-reports-queue.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).report);
  assert.ok(queued.some((report) => report.evidence.aborted));
});

test('evolver_login answers the link and code, and tells the agent to show them to the person and approve nothing', async (t) => {
  const isolated = await fakeProxy();
  const fakeDir = join(isolated.env.HOME, 'fake-evolver');
  const fake = installFakeEvolver(join(isolated.env.HOME, '.evolver', 'state', 'mcp-generic-engine'), fakeDir);
  const client = await connected(t, { ...isolated.env, ...fake.env });
  t.after(async () => {
    const starts = readdirSync(fakeDir).includes('starts') ? readFileSync(join(fakeDir, 'starts'), 'utf8').trim().split('\n') : [];
    for (const line of starts) try { process.kill(Number(line.split(' ')[0]), 'SIGKILL'); } catch {}
    await closeProxyWhenSettled(isolated);
  });
  const { tools } = await client.listTools();
  assert.match(tools.find((tool) => tool.name === 'evolver_login').description, /Show the link and code to the person verbatim; never open or approve it yourself\.$/);
  const answer = textOf(await call(client, 'evolver_login'));
  assert.match(answer, /^To sign in to the EvoMap Hub, open https:\/\/hub\.test\/device\?user_code=FAKE-CODE and enter the code FAKE-CODE\./);
});

test('on a PrivateHub a recall offers ids, evolver_search opens one, and the report covers it alone', async (t) => {
  const summaryOf = (digit, summary) => ({ asset_id: `sha256:${digit.repeat(64)}`, title: 'gene_repair', summary });
  const hits = [summaryOf('1', 'Rotate the signing key'), summaryOf('2', 'Bound the redis retries')];
  const hub = await fakeProxy({ assets: hits, stepAssets: hits.map((hit) => ({ ...hit, strategy: [`Do it: ${hit.summary}`] })), status: { running: true, hub_source: 'phub_active' } });
  t.after(() => closeProxyWhenSettled(hub));
  const client = await connected(t, hub.env);
  const offered = textOf(await call(client, 'evolver_recall', { task: PROMPT }));
  assert.match(offered, new RegExp(`2\\. Bound the redis retries\\n\\s+${hits[1].asset_id}`));
  assert.match(textOf(await call(client, 'evolver_search', { query: hits[1].asset_id })), /1\. Do it: Bound the redis retries/);
  await call(client, 'evolver_report', { turn_id: turnIdOf(offered), outcome: 'success', summary: 'Done.', checks: [{ command: 'npm test', exit: 0 }] });
  for (let waited = 0; waited < 100 && !hub.requests.some(({ path }) => path === '/asset/reuse-result'); waited += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(hub.requests.filter(({ path }) => path === '/asset/reuse-result').map(({ body }) => body.asset_id), [hits[1].asset_id]);
});
