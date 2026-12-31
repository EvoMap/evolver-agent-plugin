// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { test } from 'node:test';

import evolverOmp from '../../../hosts/omp/dist/extension.mjs';
import { PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { fakeProxy } from '../../helpers/fake-proxy.js';

const RECIPE_MARKER = '[Evolution Memory] Recipe: Stabilise flaky redis connection retries';
const unrelated = 'Explain how the moon changes the tides in the ocean.';
const messagesFor = (prompt) => [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: 1 }];

function hostOf(proxy, { env = {}, sessionId = 'omp-test-session', role = 'main' } = {}) {
  const hooks = new Map();
  const cwd = proxy.env.USERPROFILE;
  const ctx = { agent: { kind: role }, cwd, sessionManager: { getSessionId: () => sessionId } };
  evolverOmp({ on: (name, handler) => hooks.set(name, handler) }, { env: { ...proxy.env, ...env } });
  const emit = (type, fields = {}) => hooks.get(type)?.({ type, ...fields }, ctx);
  return {
    emit,
    prepare: (prompt, reason = 'prompt') => emit('before_agent_start', { prompt, reason }),
    async context(messages) { return (await emit('context', { messages }))?.messages ?? messages; },
  };
}

test('Oh My Pi gives only the active user turn a Recipe without modifying its transcript messages', async (t) => {
  const proxy = await fakeProxy({ assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  t.after(() => proxy.closeAsync());
  const host = hostOf(proxy);
  const first = messagesFor(PROMPT);
  const original = structuredClone(first);
  await host.prepare(PROMPT);

  const firstRequest = await host.context(first);
  assert.match(firstRequest[0].content.at(-1).text, /\[Evolution Memory\] Recipe: Stabilise flaky redis connection retries/);
  assert.deepEqual(first, original);

  const toolContinuation = [...first, { role: 'toolResult', toolCallId: 'test', content: [] }];
  const secondRequest = await host.context(toolContinuation);
  assert.equal(JSON.stringify(secondRequest).split(RECIPE_MARKER).length - 1, 1);
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 1);

  const otherMessages = [...first, ...messagesFor(unrelated)];
  assert.deepEqual(await host.context(otherMessages), otherMessages);
  await host.emit('agent_end');
  assert.deepEqual(await host.context(first), first);

  const resumed = hostOf(proxy);
  await resumed.emit('session_start', { reason: 'switch' });
  assert.deepEqual(await resumed.context(first), first);
  await resumed.prepare(PROMPT, 'revive');
  assert.deepEqual(await resumed.context(first), first);
  assert.deepEqual([...new Set(proxy.requests.map(({ path }) => path))].sort(), ['/asset/fetch', '/recipe/search']);
});

test('Oh My Pi ignores recall for subagents, headless work, and profiles with recall off', async (t) => {
  const proxy = await fakeProxy({ assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  t.after(() => proxy.closeAsync());
  const messages = messagesFor(PROMPT);

  for (const options of [{ role: 'sub' }, { env: { EVOLVER_HEADLESS: '1' } }, { env: { EVOLVER_RECALL: 'off' } }]) {
    const host = hostOf(proxy, options);
    await host.prepare(PROMPT);
    assert.deepEqual(await host.context(messages), messages);
  }
  assert.deepEqual(proxy.requests, []);
});

test('Oh My Pi discards a recall that finishes after a new prompt takes its place', async (t) => {
  const proxy = await fakeProxy({
    assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS,
    delays: { '/recipe/search': 250 },
  });
  t.after(() => proxy.closeAsync());
  const host = hostOf(proxy);
  const messages = messagesFor(PROMPT);
  await host.prepare(PROMPT);
  const firstContext = host.context(messages);
  const deadline = Date.now() + 5_000;
  while (!proxy.requests.some(({ path }) => path === '/recipe/search') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(proxy.requests.some(({ path }) => path === '/recipe/search'));

  await host.prepare(unrelated);
  assert.deepEqual(await firstContext, messages);
  assert.deepEqual(await host.context(messages), messages);
  assert.ok(proxy.requests.every(({ path }) => ['/asset/fetch', '/recipe/search'].includes(path)));
});
