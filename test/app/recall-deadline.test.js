import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { promptSubmitted, recallForToolResult, takeWaitingStrategy } from '../../lib/app/prompt.js';
import { recallRequestOf } from '../../lib/app/recall-request.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { fileStoresOf } from '../../lib/runtime/store/file-stores.js';
import { ASSET, PROMPT, RECIPE, RECIPE_STEPS, memoryPorts } from './memory-ports.js';

function harness(options) {
  const { ports, advance } = memoryPorts(options);
  const timers = [], requests = [];
  ports.clock.sleep = (ms, signal) => new Promise((resolve) => {
    timers.push({ ms, signal, resolve });
    signal.addEventListener('abort', resolve, { once: true });
  });
  const request = ports.proxy.request;
  ports.proxy.request = async (method, path, body, { signal, timeoutMs }) => {
    requests.push({ path, body, signal, timeoutMs });
    return request(method, path, body);
  };
  return { ports, timers, requests, advance };
}

async function fileHarness(t, options) {
  const dir = await mkdtemp(join(tmpdir(), 'evolver-recall-epoch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fixture = harness(options);
  fixture.ports.sessions = fileStoresOf({ dir, agent: 'recall-test' }).sessions;
  return fixture;
}

test('finished recall cancels its timers without aborting completed HTTP requests', async () => {
  const { ports, timers, requests } = harness();
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, /Evolution Memory/);
  assert.equal(timers.length, 2);
  assert.ok(timers.every(({ signal }) => signal.aborted));
  assert.equal(requests.length, 2);
  assert.ok(requests.every(({ signal }) => !signal.aborted));
});

for (const disruption of ['interrupt', 'supersede', 'slow project lookup']) {
  test(`a synchronous recall cannot book an obsolete turn after ${disruption}`, async () => {
    const { ports } = harness();
    const original = ports.proxy.request;
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    const projectHead = Promise.withResolvers();
    const projectStarted = Promise.withResolvers();
    let first = true;
    ports.project = { head: () => {
      projectStarted.resolve();
      return projectHead.promise;
    } };
    ports.proxy.request = async (...args) => {
      if (args[1] !== '/asset/fetch') return original(...args);
      if (!first) return { ok: true, data: { assets: [] } };
      first = false;
      entered.resolve();
      await response.promise;
      return original(...args);
    };
    const prompt = (turnId, projectDir) => promptSubmitted(ports, { sessionId: 's', turnId, prompt: PROMPT, projectDir, waitMs: 5_000 });
    const started = prompt('first', disruption === 'slow project lookup' ? '/fixture' : undefined);
    await entered.promise;
    if (disruption === 'slow project lookup') {
      await projectStarted.promise;
      response.resolve();
      await new Promise(setImmediate);
    }
    if (disruption === 'supersede') await prompt('second');
    else await turnEnded(ports, { sessionId: 's', turnId: 'first', reason: 'aborted' });
    response.resolve();
    projectHead.resolve(null);
    assert.equal((await started).injection, '');
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
  });
}

const DELIVERY_MODES = [
  ['blocking prompt', {}],
  ['late display and join', { waitMs: 0, keepLate: true }],
  ['waiting tool result', { holdForToolResult: true }],
  ['scheduled background recall', null],
];

for (const [mode, delivery] of DELIVERY_MODES) {
  test(`a ${mode} cannot deliver recall from a replaced session with the same turn number`, { timeout: 10_000 }, async (t) => {
    const { ports, requests, advance } = await fileHarness(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const proxy = ports.proxy.request;
    let recalledAssets;
    ports.proxy.request = async (...args) => {
      if (args[1] !== '/asset/fetch') return proxy(...args);
      entered.resolve();
      await release.promise;
      const response = await proxy(...args);
      recalledAssets = response.data.assets;
      return { ...response, data: { ...response.data, trial_withheld: { asset_id: 'sha256:' + 'b'.repeat(64), withheld_id: 'old-trial' } } };
    };

    const oldPrompt = { sessionId: 's', turnId: 'old', prompt: PROMPT, waitMs: 5_000 };
    let scheduled;
    if (!delivery) {
      ports.settings = { recall: false };
      const { turn, sessionEpoch } = await promptSubmitted(ports, oldPrompt);
      scheduled = { sessionId: oldPrompt.sessionId, turn, sessionEpoch };
    }
    const pending = delivery ? promptSubmitted(ports, { ...oldPrompt, ...delivery }) : recallForToolResult(ports, scheduled);
    const replacement = { ...oldPrompt, turnId: 'new', prompt: 'Review the replacement report.' };
    let state;
    try {
      await entered.promise;
      const previous = await ports.sessions.read('s');
      await ports.sessions.update('s', () => ({}));
      advance(1);
      ports.settings = { recall: false };
      await promptSubmitted(ports, replacement);
      state = await ports.sessions.read('s');
      assert.equal(state.turn, previous.turn);
      assert.notEqual(state.sessionEpoch, previous.sessionEpoch);
      assert.equal(state.open, true);
    } finally {
      release.resolve();
    }

    const result = await pending;
    if (delivery) assert.equal(result.injection, '');
    if (delivery?.keepLate) {
      const late = await result.late;
      assert.match(late.text, /Evolution Memory/);
      assert.equal(await late.show(), false);
      assert.equal(await late.join(), false);
    }
    assert.ok(recalledAssets?.length > 0);
    if (scheduled) await recallForToolResult(ports, scheduled);
    assert.equal(await takeWaitingStrategy(ports, { sessionId: 's', turnId: 'new' }), '');
    assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 1);
    assert.deepEqual(await ports.sessions.read('s'), state);
  });
}

test('a tool-result callback cannot take a replacement epoch strategy when the host reuses its turn ID', { timeout: 10_000 }, async (t) => {
  const second = {
    ...ASSET, asset_id: 'sha256:' + 'c'.repeat(64), short_title: 'Replacement report strategy',
    signals_match: ['replacement report'],
  };
  const { ports, advance } = await fileHarness(t, { assets: [ASSET, second] });
  const target = { sessionId: 's', turnId: 'reused-id' };
  const hold = { ...target, waitMs: 5_000, holdForToolResult: true };
  const old = await promptSubmitted(ports, { ...hold, prompt: PROMPT });
  const enteringUpdate = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sessions = ports.sessions;
  const pending = takeWaitingStrategy({
    ...ports,
    sessions: {
      ...sessions,
      async update(...args) {
        enteringUpdate.resolve();
        await release.promise;
        return sessions.update(...args);
      },
    },
  }, target);
  try {
    await enteringUpdate.promise;
    await sessions.update('s', () => ({}));
    advance(1);
    const replacement = await promptSubmitted(ports, { ...hold, prompt: 'Review the replacement report.' });
    assert.equal(replacement.turn, old.turn);
    assert.notEqual(replacement.sessionEpoch, old.sessionEpoch);
  } finally {
    release.resolve();
  }
  assert.equal(await pending, '');
  assert.match(await takeWaitingStrategy(ports, target), /Replacement report strategy/);
  assert.equal(await takeWaitingStrategy(ports, target), '');
  assert.deepEqual(Object.keys((await sessions.read('s')).injected), [second.asset_id]);
});

test('a recall that misses the hook deadline aborts only its outstanding work', async () => {
  const { ports, timers } = harness();
  const requests = [];
  ports.proxy.request = (_method, path, _body, { signal }) => new Promise((resolve) => {
    requests.push(signal);
    signal.addEventListener('abort', () => resolve(path === '/recipe/search' ? { ok: true, data: [RECIPE] } : { ok: false }), { once: true });
  });
  const opened = promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  while (timers.length < 2) await new Promise(setImmediate);
  timers.find(({ ms }) => ms === 5_000).resolve();
  assert.equal((await opened).injection, '');
  await new Promise(setImmediate);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((signal) => signal.aborted));
  assert.ok(timers.every(({ signal }) => signal.aborted));
});

test('late recall keeps its requests alive until the strategy lands, then cancels its timer', async () => {
  const { ports, timers, requests } = harness();
  const request = ports.proxy.request;
  const ready = Promise.withResolvers();
  ports.proxy.request = async (...args) => { await ready.promise; return request(...args); };
  const { injection, late } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 0, keepLate: true });
  assert.equal(injection, '');
  assert.ok(timers.every(({ signal }) => !signal.aborted));
  ready.resolve();
  assert.match((await late).text, /Evolution Memory/);
  assert.ok(requests.every(({ signal }) => !signal.aborted));
  assert.ok(timers.every(({ signal }) => signal.aborted));
});

test('a blocking recall forwards the hook budget to Recipe search, text recall and Recipe step fetch', async () => {
  const { ports, requests } = harness({ recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  const waitMs = 9_832.4;
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs });
  assert.match(injection, /Unbound redis retries/);
  assert.deepEqual(requests.map(({ path }) => path), ['/recipe/search', '/asset/fetch', '/asset/fetch']);
  assert.ok(requests[2].body.asset_ids.length > 0);
  for (const { body, timeoutMs } of requests) {
    assert.equal(body.timeout_ms, 9_833);
    assert.equal(timeoutMs, waitMs);
  }
});

test('a positive Hub budget is clamped without changing the local transport budget', async () => {
  const body = { text: PROMPT };
  for (const [waitMs, expected] of [[25.5, 100], [45_000, 30_000]]) {
    const proxy = { request(_method, _path, payload, { timeoutMs }) {
      assert.deepEqual(payload, { ...body, timeout_ms: expected });
      assert.equal(timeoutMs, waitMs);
      return { ok: true };
    } };
    const recall = recallRequestOf(proxy, { timeoutMs: waitMs });
    assert.equal((await recall.request('POST', '/asset/fetch', body)).ok, true);
  }
  assert.equal(Object.hasOwn(body, 'timeout_ms'), false);
});

test('a recall that may still answer late keeps the Proxy default per request', async () => {
  const { ports, requests } = harness();
  const { late } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 0, keepLate: true });
  await late;
  assert.ok(requests.length > 0);
  assert.ok(requests.every(({ body, timeoutMs }) => timeoutMs === undefined && !Object.hasOwn(body, 'timeout_ms')));
});
