// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
  const agentDir = join(cwd, 'omp-agent');
  const ctx = { agent: { kind: role }, cwd, sessionManager: { getSessionId: () => sessionId },
    isIdle: () => true, hasPendingMessages: () => false };
  evolverOmp({
    on: (name, handler) => hooks.set(name, handler),
    getAllTools: () => [{ name: 'bash', sourceInfo: { source: 'builtin', path: '<builtin:bash>' } }],
  }, { env: { ...proxy.env, PI_CODING_AGENT_DIR: agentDir, EVOLVER_AUTO_DISTILL: 'off', ...env } });
  const emit = (type, fields = {}) => hooks.get(type)?.({ type, ...fields }, ctx);
  return {
    emit, sessionId, dir: join(agentDir, 'evolver-plugin'),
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
  assert.deepEqual([...new Set(proxy.requests.map(({ path }) => path))].sort(), ['/asset/fetch', '/proxy/status', '/recipe/search']);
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
  assert.deepEqual(proxy.requests.map(({ path }) => path), ['/proxy/status']);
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
  assert.ok(proxy.requests.every(({ path }) => ['/asset/fetch', '/proxy/status', '/recipe/search'].includes(path)));
});

async function verifiedFixture(t, { traceStatus = 0, endingStatus = traceStatus, delivered = true, workdir } = {}) {
  const proxy = await fakeProxy({ assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS });
  t.after(() => proxy.closeAsync());
  const host = hostOf(proxy);
  const messages = messagesFor(PROMPT);
  await host.prepare(PROMPT);
  const providerMessages = await host.context(messages);
  assert.match(JSON.stringify(providerMessages), /Stabilise flaky redis connection retries/);
  await host.emit('before_provider_request', { payload: { model: 'fixture', messages: delivered ? providerMessages : messages } });
  host.emit('after_provider_response', { status: 200 });
  const cwd = workdir && resolve(proxy.env.USERPROFILE, workdir);
  if (cwd) await mkdir(cwd, { recursive: true });
  const command = (workdir ? `cd ${workdir} && ` : '') + 'node --test fixture.test.cjs';
  const details = (status) => ({ trace: { status }, ...(cwd && { cwd }) });
  const identity = { toolName: 'bash', toolCallId: 'native-shell-call' };
  host.emit('tool_execution_start', { ...identity, args: { command } });
  host.emit('tool_result', { ...identity, input: { command }, details: details(traceStatus), isError: traceStatus !== 0 });
  host.emit('tool_execution_end', {
    ...identity, result: { details: details(endingStatus) }, isError: endingStatus !== 0,
  });
  const reply = { role: 'assistant', stopReason: 'stop', timestamp: 2, content: [{
    type: 'text', text: 'I traced the test failure to the Redis connection retry path, ran the matching verification and inspected its result.',
  }] };
  const controller = new AbortController();
  const stop = () => host.emit('session_stop', { session_id: host.sessionId, signal: controller.signal, last_assistant_message: reply });
  const finish = (fields = {}) => host.emit('agent_end', { messages: [...messages, reply], ...fields });
  const count = async (file, json = true) => {
    const content = await readFile(join(host.dir, 'omp-' + file), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return content ? (json ? Object.keys(JSON.parse(content)).length : content.trim().split(/\r?\n/).filter(Boolean).length) : 0;
  };
  return {
    host, controller, messages, stop, finish,
    candidates: () => count('distill-ranges.json'),
    queued: () => count('reports-queue.jsonl', false),
    reports: () => proxy.requests.filter(({ path }) => path === '/asset/reuse-result'),
  };
}

test('Oh My Pi settles a foreground test only after a final successful run end', async (t) => {
  const run = await verifiedFixture(t);
  await run.stop();
  await run.finish({ willContinue: true, awaitingAsyncWork: true });
  assert.equal(await run.candidates(), 0);
  assert.equal(run.reports().length, 0);
  await run.finish();
  assert.equal(await run.candidates(), 1);
  await run.finish();
  await run.host.emit('session_shutdown');
  assert.ok(run.reports().length > 0);
  assert.ok(run.reports().every(({ body }) => body.evidence.source === 'observed' && body.evidence.check?.passed === true));
});

test('Oh My Pi drops a passed check on cancel and cannot adopt mismatched native receipts', async (t) => {
  for (const ending of ['cancelled', 'no-session-stop', 'mismatched']) {
    const run = await verifiedFixture(t, ending === 'mismatched' ? { endingStatus: 1 } : {});
    if (ending !== 'no-session-stop') await run.stop();
    if (ending === 'cancelled') run.controller.abort();
    await run.finish();
    await run.host.emit('session_shutdown');
    assert.equal(await run.candidates(), 0, ending);
    assert.equal(await run.queued(), 0, ending);
    assert.equal(run.reports().length, 0, ending);
  }
});

test('Oh My Pi does not report a test that passed before a later write', async (t) => {
  const run = await verifiedFixture(t);
  run.host.emit('tool_execution_start', { toolName: 'edit', toolCallId: 'later-write', args: { path: 'retry.js' } });
  run.host.emit('tool_execution_end', { toolName: 'edit', toolCallId: 'later-write', result: { details: {} }, isError: false });
  await run.stop();
  await run.finish();
  await run.host.emit('session_shutdown');
  assert.equal(await run.candidates(), 0);
  assert.equal(await run.queued(), 0);
  assert.equal(run.reports().length, 0);
});

test('Oh My Pi accepts a relocated Bash check only within the session workspace', async (t) => {
  for (const [workdir, count] of [['..', 0], ['packages', 1]]) {
    const run = await verifiedFixture(t, { workdir });
    await run.stop();
    await run.finish();
    await run.host.emit('session_shutdown');
    assert.equal(await run.candidates(), count, workdir);
    assert.equal(run.reports().length > 0, count > 0, workdir);
    if (count === 0) assert.equal(await run.queued(), 0, workdir);
  }
});

test('Oh My Pi does not report a Recipe missing from the delivered provider request', async (t) => {
  const run = await verifiedFixture(t, { delivered: false });
  await run.stop();
  await run.finish();
  await run.host.emit('session_shutdown');
  assert.equal(await run.candidates(), 1);
  assert.equal(await run.queued(), 0);
  assert.equal(run.reports().length, 0);
});
