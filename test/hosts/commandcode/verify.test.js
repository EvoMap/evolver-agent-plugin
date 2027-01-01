// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import install from '../../../hosts/commandcode/dist/evolver.mjs';
import { createPluginChannel } from '../../../lib/channels/plugin/adapter.js';
import { fileStoresOf } from '../../../lib/runtime/store/file-stores.js';
import { PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { fakeProxy } from '../../helpers/fake-proxy.js';

const PASS = 'pass.test.cjs';
const FAIL = 'fail.test.cjs';
const FINAL = 'Verified the Redis retry fixture.';
const passingPath = '/asset/reuse-result';

async function fixture(t, enabled = true) {
  const proxy = await fakeProxy({
    assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS,
    delays: { [passingPath]: 150 },
  });
  let channel;
  t.after(async () => {
    await channel?.idle();
    channel?.close();
    await proxy.closeAsync();
  });
  const stores = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'commandcode' });
  for (const [name, code] of [[PASS, 0], [FAIL, 1]]) {
    writeFileSync(join(proxy.env.HOME, name), `require('node:test')('fixture', () => { if (${code}) throw new Error('failed'); });\n`);
  }
  const session = {};
  let tool;
  const hooks = {};
  const listeners = new Map();
  install({
    session,
    hooks: (next) => Object.assign(hooks, next),
    on: (event, listener) => listeners.set(event, listener),
    addTool: (module) => { tool = module; },
  }, {
    env: { ...proxy.env, EVOLVER_COMMAND_CODE_TEST_FILES: enabled ? JSON.stringify([PASS, FAIL]) : '' },
    connect(options) {
      channel = createPluginChannel(options);
      return channel;
    },
  });
  hooks.onSessionStart();

  async function begin(id) {
    const controller = new AbortController();
    const { signal } = controller;
    const ctx = { session, signal, cwd: proxy.env.HOME };
    const messages = [{ role: 'user', meta: { messageId: id, source: 'user' }, content: [{ type: 'text', text: PROMPT }] }];
    const state = { messages, sessionId: id };
    hooks.transformInput({ text: PROMPT });
    assert.equal(hooks.onTurnStart({ state, turnNumber: 1 }, ctx), state);
    await hooks.transformContext({ messages, state, signal }, ctx);
    return {
      observeOtherTool() {
        hooks.beforeToolCall({ state, toolCallId: 'edit', toolName: 'write', input: {} }, ctx);
      },
      async execute(testFile, { beforeId = 'check', afterId = beforeId, wrongSignal = false, permissionMode } = {}) {
        const input = { testFile };
        const payload = { toolName: 'evolver_verify', state, input };
        const pre = hooks.beforeToolCall({ ...payload, toolCallId: beforeId }, ctx);
        if (pre?.block) return { ok: false, error: pre.additionalContext };
        const reply = await tool.run({ input, signal: wrongSignal ? new AbortController().signal : signal,
          ...(permissionMode && { permissionMode }) });
        hooks.afterToolCall({ ...payload, toolCallId: afterId, isError: !reply.ok, result: reply.content }, ctx);
        return reply;
      },
      async end({ reason = 'end_turn', abort = false, abortBeforeRunEnd = false } = {}) {
        if (abort) controller.abort();
        const final = { ...state, messages: [...messages, { role: 'assistant', content: [{ type: 'text', text: FINAL }] }] };
        const result = { stopReason: reason, finalText: FINAL };
        await hooks.onRunEnd({ state: final, result }, ctx);
        if (abortBeforeRunEnd) controller.abort();
        await listeners.get('run_end')?.({ type: 'run_end', result });
        await channel?.idle();
      },
    };
  }
  const reports = () => proxy.requests.filter(({ path }) => path === passingPath);
  const pending = () => stores.candidates.read();
  return { begin, reports, pending, tool, outbox: stores.outbox };
}

test('an opted-in run reports its own test verdict only after native completion', async (t) => {
  for (const [testFile, exit] of [[PASS, 0], [FAIL, 1]]) await t.test(testFile, async (t) => {
    const { begin, reports, pending, tool, outbox } = await fixture(t);
    assert.equal(tool.schema.name, 'evolver_verify');
    assert.equal(tool.readOnly, false);
    const run = await begin('verified');
    assert.match((await run.execute(testFile)).content[0].text, new RegExp(`exit code ${exit}`, 'i'));
    assert.equal(reports().length, 0, 'tool success does not send a report');
    assert.deepEqual(await pending(), {}, 'tool success does not create a candidate');
    await run.end();
    await run.end();
    assert.equal(await outbox.some((entry) => Boolean(entry.sentAt)), true, 'the Proxy acknowledged a report');
    assert.equal(await outbox.some((entry) => !entry.sentAt), false, 'all reports drained');
    assert.equal(reports().length, 2, 'each Recipe step is reported once');
    assert.ok(reports().every(({ body }) => body.outcome === (exit === 0 ? 'success' : 'failed')
      && body.evidence.check.passed === (exit === 0)));
    const turns = Object.values(await pending()).flatMap(({ turns }) => turns);
    const checks = turns.flatMap(({ steps }) => steps.filter(({ kind }) => kind === 'check'));
    assert.equal(turns.length, 1);
    assert.deepEqual(checks.map(({ command, exit, failed }) => [command, exit, failed]),
      [[`node --test ${testFile}`, exit, exit !== 0]]);
  });
});

test('Esc after a verified test pass does not deliver a report or add a candidate', async (t) => {
  const { begin, reports, pending, outbox } = await fixture(t);
  const run = await begin('cancelled');
  assert.match((await run.execute(PASS)).content[0].text, /exit code 0/i);
  await run.end({ reason: 'interrupted', abort: true });
  await run.end();
  assert.deepEqual(reports(), []);
  assert.deepEqual(await pending(), {});
  assert.equal(await outbox.some(() => true), false);
});

test('unmatched callbacks and cancelled runs cannot attach test evidence', async (t) => {
  for (const scenario of ['handler signal', 'completion ID', 'aborted hook', 'Esc before run_end', 'plan mode', 'unapproved file']) {
    await t.test(scenario, async (t) => {
      const { begin, reports, pending, outbox } = await fixture(t);
      const run = await begin('unverified');
      const input = scenario === 'unapproved file' ? '../pass.test.cjs' : PASS;
      const reply = await run.execute(input, {
        ...(scenario === 'handler signal' && { wrongSignal: true }),
        ...(scenario === 'completion ID' && { afterId: 'another-call' }),
        ...(scenario === 'plan mode' && { permissionMode: 'plan' }),
      });
      assert.equal(reply.ok, ['completion ID', 'aborted hook', 'Esc before run_end'].includes(scenario));
      await run.end({ abort: scenario === 'aborted hook', abortBeforeRunEnd: scenario === 'Esc before run_end' });
      assert.deepEqual(reports(), []);
      assert.deepEqual(await pending(), {});
      assert.equal(await outbox.some(() => true), false);
    });
  }
});

test('a parallel verification batch cannot report a misleading last verdict', async (t) => {
  const { begin, reports, pending, outbox } = await fixture(t);
  const run = await begin('parallel');
  const [failed, passed] = await Promise.all([
    run.execute(FAIL, { beforeId: 'slow-check' }),
    run.execute(PASS, { beforeId: 'fast-check' }),
  ]);
  assert.match(failed.content[0].text, /exit code 1/i);
  assert.equal(passed.ok, false);
  await run.end();
  assert.deepEqual(reports(), []);
  assert.deepEqual(await pending(), {});
  assert.equal(await outbox.some(() => true), false);
});

test('the adapter registers no verification tool by default', async (t) => {
  const { tool, begin, reports, pending } = await fixture(t, false);
  assert.equal(tool, undefined);
  await (await begin('recall-only')).end();
  assert.deepEqual(reports(), []);
  assert.deepEqual(await pending(), {});
});

test('a later edit leaves the earlier verification pass out of reports and candidates', async (t) => {
  const { begin, reports, pending, outbox } = await fixture(t);
  const run = await begin('edited');
  assert.match((await run.execute(PASS)).content[0].text, /exit code 0/i);
  run.observeOtherTool();
  await run.end();
  assert.deepEqual(reports(), []);
  assert.deepEqual(await pending(), {});
  assert.equal(await outbox.some(() => true), false);
});
