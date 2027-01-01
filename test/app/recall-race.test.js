import assert from 'node:assert/strict';
import { test } from 'node:test';

import { promptSubmitted, recallForToolResult, takeWaitingStrategy } from '../../lib/app/prompt.js';
import { recallWhenStuck } from '../../lib/app/stuck-recall.js';
import { PROMPT, memoryPorts } from './memory-ports.js';

const at = { sessionId: 's1' };
const prompt = (ports, options = {}) => promptSubmitted(ports, { ...at, prompt: PROMPT, waitMs: 5_000, ...options });
const busy = () => Object.assign(new Error('lock unavailable'), { code: 'ELOCKED' });
const stopTimers = (ports) => {
  ports.clock.sleep = (_ms, signal) => new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
};

async function replace({ ports, advance }, keepWaiting = false) {
  const old = await ports.sessions.read(at.sessionId);
  await ports.sessions.update(at.sessionId, () => ({}));
  advance(10_000);
  await prompt(ports, keepWaiting ? { holdForToolResult: true } : { prompt: 'Inspect an unrelated uploader report.' });
  const replacement = await ports.sessions.read(at.sessionId);
  assert.deepEqual([replacement.turn, replacement.turnId], [old.turn, old.turnId]);
  assert.notEqual(replacement.sessionEpoch, old.sessionEpoch);
  return replacement;
}

test('a lifecycle lock release failure preserves the turn it already opened', async () => {
  const { ports, requests } = memoryPorts();
  const releaseFailure = busy();
  ports.sessions.withSession = async (_id, open) => {
    await open();
    throw releaseFailure;
  };

  const result = await prompt(ports);
  const session = await ports.sessions.read(at.sessionId);
  assert.equal(result.skipped, releaseFailure);
  assert.deepEqual([result.turn, session.turn, session.open], [1, 1, true]);
  assert.match(result.injection, /Evolution Memory/);
  assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 1);
});

test('an ELOCKED from inside turn opening is propagated without retrying outside the lifecycle lock', async () => {
  const { ports, requests } = memoryPorts();
  const stateFailure = busy();
  let writes = 0;
  const update = ports.sessions.update;
  ports.sessions.update = async (...args) => {
    if (++writes === 1) throw stateFailure;
    return update(...args);
  };

  await assert.rejects(prompt(ports), (error) => error === stateFailure);
  assert.equal(writes, 1);
  assert.deepEqual(await ports.sessions.read(at.sessionId), {});
  assert.deepEqual(requests, []);
});

test('a prompt recall ready before its Git HEAD read cannot book or return a strategy after replacement', async (t) => {
  for (const name of ['next turn', 'same turn number in a new epoch']) await t.test(name, async () => {
    const made = memoryPorts();
    const { ports } = made;
    const head = Promise.withResolvers();
    const recalled = Promise.withResolvers();
    ports.project.head = () => head.promise;
    ports.clock.sleep = (_ms, signal) => new Promise((resolve) => signal.addEventListener('abort', () => {
      recalled.resolve();
      resolve();
    }, { once: true }));
    const running = prompt(ports, { projectDir: '/old' });
    let replacement;
    try {
      await recalled.promise;
      await new Promise(setImmediate);
      if (name === 'next turn') {
        await prompt(ports, { prompt: 'Inspect an unrelated uploader report.' });
        replacement = await ports.sessions.read(at.sessionId);
      } else {
        replacement = await replace(made);
      }
    } finally {
      head.resolve({ root: '/old', head: 'old-head' });
    }
    assert.equal((await running).injection, '');
    assert.deepEqual(replacement.injected, {});
    assert.deepEqual(await ports.sessions.read(at.sessionId), replacement);
  });
});

test('a late strategy cannot mark itself shown or join the same turn number in a new epoch', async () => {
  const made = memoryPorts();
  const { ports } = made;
  const { late } = await prompt(ports, { waitMs: 0, keepLate: true });
  const strategy = await late;
  assert.match(strategy.text, /Evolution Memory/);
  const replacement = await replace(made);
  assert.equal(await strategy.show(), false);
  assert.equal(await strategy.join(), false);
  assert.deepEqual(await ports.sessions.read(at.sessionId), replacement);
});

test('a recall cannot send a withheld trial or waiting strategy to a replacement epoch', async (t) => {
  for (const mode of ['prompt holds it', 'deferred waits to write it']) await t.test(mode, async () => {
    const made = memoryPorts();
    const { ports } = made;
    stopTimers(ports);
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    let running;
    if (mode === 'prompt holds it') {
      const request = ports.proxy.request;
      ports.proxy.request = async (method, path, body) => {
        const result = await request(method, path, body);
        if (path !== '/asset/fetch' || body.text !== PROMPT) return result;
        reached.resolve();
        await release.promise;
        return { ...result, data: {
          ...result.data, trial_withheld: { asset_id: 'sha256:' + 'b'.repeat(64), withheld_id: 'old-trial' },
        } };
      };
      running = prompt(ports, { holdForToolResult: true });
    } else {
      const { turn, sessionEpoch } = await prompt(ports, { waitMs: 0 });
      const update = ports.sessions.update;
      ports.sessions.update = async (...args) => {
        ports.sessions.update = update;
        reached.resolve();
        await release.promise;
        return update(...args);
      };
      running = recallForToolResult(ports, { ...at, turn, sessionEpoch });
    }
    let replacement;
    try {
      await reached.promise;
      replacement = await replace(made);
    } finally {
      release.resolve();
    }
    await running;
    assert.deepEqual(await ports.sessions.read(at.sessionId), replacement);
  });
});

test('a tool result cannot consume the waiting strategy of a replacement epoch', async () => {
  const made = memoryPorts();
  const { ports } = made;
  await prompt(ports, { holdForToolResult: true });
  const update = ports.sessions.update;
  const held = Promise.withResolvers();
  const resume = Promise.withResolvers();
  ports.sessions.update = async (...args) => {
    ports.sessions.update = update;
    held.resolve();
    await resume.promise;
    return update(...args);
  };
  const result = takeWaitingStrategy(ports, at);
  let replacement;
  try {
    await held.promise;
    replacement = await replace(made, true);
    assert.ok(replacement.waiting);
  } finally {
    resume.resolve();
  }
  assert.equal(await result, '');
  assert.deepEqual(await ports.sessions.read(at.sessionId), replacement);
});

test('a failed check cannot claim or book a recall for a replacement epoch', async (t) => {
  for (const pause of ['before claim', 'after claim']) await t.test(pause, async () => {
    const made = memoryPorts();
    const { ports, requests } = made;
    await prompt(ports, { waitMs: 0 });
    stopTimers(ports);
    const reached = Promise.withResolvers();
    const release = Promise.withResolvers();
    if (pause === 'before claim') {
      const read = ports.notes.read;
      ports.notes.read = async (...args) => {
        const notes = await read(...args);
        reached.resolve();
        await release.promise;
        return notes;
      };
    } else {
      const request = ports.proxy.request;
      ports.proxy.request = async (method, path, body) => {
        const reply = await request(method, path, body);
        if (path === '/asset/fetch' && body.context?.trigger === 'check_failed') {
          reached.resolve();
          await release.promise;
        }
        return reply;
      };
    }
    const note = { kind: 'shell', command: 'npm test', exit: 1, output: 'AssertionError: Redis connection refused after redis retries' };
    const running = recallWhenStuck(ports, { ...at, note, waitMs: 5_000 });
    let replacement;
    try {
      await reached.promise;
      replacement = await replace(made);
    } finally {
      release.resolve();
    }
    assert.equal(await running, '');
    assert.deepEqual(await ports.sessions.read(at.sessionId), replacement);
    assert.equal(requests.filter(({ path, body }) => path === '/asset/fetch' && body.context?.trigger === 'check_failed').length,
      pause === 'before claim' ? 0 : 1);
  });
});
