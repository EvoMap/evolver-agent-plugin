import assert from 'node:assert/strict';
import { test } from 'node:test';

import { distillText } from '../../lib/app/commands/distill.js';
import { distillDue, distillSession } from '../../lib/app/distill-session.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { MAX_ATTEMPTS, RETRY_BASE_MS } from '../../lib/distill/range.js';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, IR, fixTurn } from './work-turns.js';

// A model the upstream gateway refuses or throttles, answering as the relay hands it over: a plain Error whose message
// is the gateway's text, without a code.

const PROJECT = {
  root: '/proj',
  head: 'f'.repeat(40),
  diff: 'diff --git a/lib/redis.js b/lib/redis.js\n--- a/lib/redis.js\n+++ b/lib/redis.js\n@@ -1 +1 @@\n-export const options = {};\n+export const options = { maxRetriesPerRequest: null };\n',
};
const ALLOWLIST = 'model "claude-sonnet-5" is not in this organization\'s allowlist';
const distills = (requests) => requests.filter((request) => request.path === '/conversation/distill');

async function endedSession(options = {}) {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, ...options });
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  return made;
}

/** A model that refuses every id in `refused` with `message` and answers the others with the IR; `calls` lists the ids asked. */
function gateway({ refused = ['model-x'], message = ALLOWLIST, make = (text) => new Error(text) } = {}) {
  const calls = [];
  return {
    calls,
    async complete(model) {
      calls.push(model);
      if (refused.includes(model)) throw make(message);
      return { answer: JSON.stringify(IR) };
    },
  };
}

test('a model the gateway\'s allowlist refuses blocks the range: no try is counted, nothing is discarded, no Proxy request', async () => {
  const model = gateway();
  const { ports, requests, advance } = await endedSession({ model });
  for (let round = 0; round < MAX_ATTEMPTS + 2; round++) {
    const outcomes = await distillDue(ports);
    assert.equal(outcomes.length, round === 0 ? 1 : 0, 'a parked range is not claimed again');
    if (round === 0) assert.deepEqual([outcomes[0].status, outcomes[0].reason], ['blocked', 'model_not_allowed']);
    advance(RETRY_BASE_MS * 4);
  }
  const range = (await ports.candidates.read()).s1;
  assert.ok(range, 'the work is still waiting');
  assert.deepEqual([range.attempts, range.claimedBy, range.blocked.reason], [0, null, 'model_not_allowed']);
  assert.deepEqual(distills(requests), []);
  const last = (await ports.outcomes.read()).at(-1);
  assert.deepEqual([last.status, last.reason], ['blocked', 'model_not_allowed']);
  assert.match(last.error, /allowlist/);
});

test('an authentication refusal blocks the range as well, whether it names a status or only words', async () => {
  const cases = [
    ['HTTP 403 Forbidden', 'model_auth_rejected', (text) => Object.assign(new Error(text), { status: 403 })],
    ['Invalid API key provided', 'model_auth_rejected', (text) => new Error(text)],
    ['401 Unauthorized: token expired', 'model_auth_rejected', (text) => new Error(text)],
  ];
  for (const [message, reason, make] of cases) {
    const { ports } = await endedSession({ model: gateway({ message, make }) });
    const [outcome] = await distillDue(ports);
    assert.deepEqual([outcome.status, outcome.reason], ['blocked', reason], message);
    assert.equal((await ports.candidates.read()).s1.attempts, 0, message);
  }
});

test('a refused model parks the range, and the next work turn lets it try again', async () => {
  const model = gateway();
  const { ports, advance } = await endedSession({ model });
  await distillDue(ports);
  model.complete = async () => ({ answer: JSON.stringify(IR) });
  advance(RETRY_BASE_MS);
  assert.deepEqual(await distillDue(ports), [], 'parked until the person works again');
  await fixTurn(ports, 's1', { prompt: 'and the second flaky test' });
  await sessionEnded(ports, { sessionId: 's1', projectDir: '/proj' });
  assert.equal((await distillDue(ports))[0].status, 'drafted');
});

test('the on-demand command reports a refused model as blocked and keeps the work', async () => {
  const { ports } = await endedSession({ model: gateway() });
  const outcome = await distillSession(ports, { sessionId: 's1' });
  assert.deepEqual([outcome.status, outcome.reason], ['blocked', 'model_not_allowed']);
  assert.ok((await ports.candidates.read()).s1);
  const text = distillText(outcome);
  assert.match(text.text ?? String(text), /model_not_allowed/);
  assert.match(text.text ?? String(text), /allowlist|not allowed|fallback/i);
});

test('a configured fallback model takes over when the first is refused', async () => {
  const model = gateway();
  const { ports, requests } = await endedSession({ model });
  ports.settings = { distillFallbackModels: ['fallback-a'] };
  const [outcome] = await distillDue(ports);
  assert.equal(outcome.status, 'drafted');
  assert.deepEqual(model.calls, ['model-x', 'fallback-a']);
  assert.equal(distills(requests).length, 1);
  assert.equal((await ports.candidates.read()).s1, undefined);
});

test('fallbacks are tried in order, skipping the refused ones, and all refused leaves the work pending', async () => {
  const model = gateway({ refused: ['model-x', 'fallback-a', 'fallback-b'] });
  const { ports, requests } = await endedSession({ model });
  ports.settings = { distillFallbackModels: ['fallback-a', 'model-x', 'fallback-b'] };
  const [outcome] = await distillDue(ports);
  assert.deepEqual([outcome.status, outcome.reason], ['blocked', 'model_not_allowed']);
  assert.deepEqual(model.calls, ['model-x', 'fallback-a', 'fallback-b'], 'the route\'s own model is not asked twice');
  const range = (await ports.candidates.read()).s1;
  assert.deepEqual([range.attempts, range.blocked.reason], [0, 'model_not_allowed']);
  assert.deepEqual(distills(requests), []);
});

test('a failure that is not a refusal does not move to a fallback, and still counts as a try', async () => {
  const calls = [];
  const model = { complete: async (id) => { calls.push(id); throw new Error('socket hang up'); } };
  const { ports } = await endedSession({ model });
  ports.settings = { distillFallbackModels: ['fallback-a'] };
  const [outcome] = await distillDue(ports);
  assert.equal(outcome.status, 'model_failed');
  assert.deepEqual(calls, ['model-x']);
  assert.equal((await ports.candidates.read()).s1.attempts, 1);
});

test('without configured fallbacks a refused model behaves as blocked and asks no other model', async () => {
  const model = gateway();
  const { ports } = await endedSession({ model });
  ports.settings = { distillFallbackModels: [] };
  const [outcome] = await distillDue(ports);
  assert.equal(outcome.status, 'blocked');
  assert.deepEqual(model.calls, ['model-x']);
});

test('a captured route that is not a plain model id is never swapped for a fallback', async () => {
  const calls = [];
  const route = { configDigest: 'a'.repeat(8), selection: { id: 'x' } };
  const model = { capture: () => route, complete: async (id) => { calls.push(id); throw new Error(ALLOWLIST); } };
  const { ports } = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model });
  await fixTurn(ports, 's1', { model: route });
  await sessionEnded(ports, { sessionId: 's1', projectDir: '/proj' });
  ports.settings = { distillFallbackModels: ['fallback-a'] };
  const [outcome] = await distillDue(ports);
  assert.equal(outcome.status, 'blocked');
  assert.deepEqual(calls, [route]);
});

test('a throttled model (429, no available deployment) waits its retry-after and costs no try', async () => {
  const messages = [
    ['429 Too Many Requests, retry-after: 90', 90_000],
    ['No deployments available for selected model, try again in 45 seconds', 60_000],
    ['429 rate limit exceeded', RETRY_BASE_MS],
  ];
  for (const [message, waitMs] of messages) {
    const model = gateway({ message });
    const { ports, advance, requests } = await endedSession({ model });
    model.complete = async () => { throw new Error(message); };
    const [outcome] = await distillDue(ports);
    assert.equal(outcome.status, 'model_failed', message);
    const range = (await ports.candidates.read()).s1;
    assert.equal(range.attempts, 0, `${message}: no try counted`);
    assert.equal(range.retryAt, ports.clock.now() + waitMs, message);
    advance(waitMs - 1);
    assert.deepEqual(await distillDue(ports), [], `${message}: still waiting`);
    advance(1);
    model.complete = async () => ({ answer: JSON.stringify(IR) });
    assert.equal((await distillDue(ports))[0].status, 'drafted', message);
    assert.equal(distills(requests).length, 1);
  }
});

test('throttling never uses up the tries: more than MAX_ATTEMPTS throttled rounds keep the work', async () => {
  const { ports, advance } = await endedSession({ model: { complete: async () => { throw new Error('429 Too Many Requests'); } } });
  for (let round = 0; round < MAX_ATTEMPTS + 2; round++) {
    assert.equal((await distillDue(ports))[0].status, 'model_failed');
    advance(RETRY_BASE_MS);
  }
  assert.deepEqual([(await ports.candidates.read()).s1.attempts], [0]);
});
