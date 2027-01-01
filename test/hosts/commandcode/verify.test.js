// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import install from '../../../hosts/commandcode/dist/evolver.mjs';
import { createPluginChannel } from '../../../lib/channels/plugin/adapter.js';
import { fileStoresOf } from '../../../lib/runtime/store/file-stores.js';
import { PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { DRAFTED, methodAnswerTo } from '../../app/work-turns.js';
import { fakeProxy } from '../../helpers/fake-proxy.js';

const PASS = 'pass.test.cjs';
const FAIL = 'fail.test.cjs';
const FINAL = 'Verified the Redis retry fixture.';
const passingPath = '/asset/reuse-result';
const COMMAND_SCRIPT = fileURLToPath(new URL('../../../bin/command.mjs', import.meta.url));

async function fixture(t, enabled = true) {
  const proxy = await fakeProxy({
    assets: [], recipes: [RECIPE], stepAssets: RECIPE_STEPS,
    delays: { [passingPath]: 150 },
    distillAnswer: DRAFTED,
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
  const commands = new Map();
  install({
    session,
    hooks: (next) => Object.assign(hooks, next),
    on: (event, listener) => listeners.set(event, listener),
    addTool: (module) => { tool = module; },
    addCommand: (command) => commands.set(command.name, command.handler),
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
      async end({ reason = 'end_turn', abort = false, abortBeforeRunEnd = false, beforePublicEnd } = {}) {
        if (abort) controller.abort();
        const final = { ...state, messages: [...messages, { role: 'assistant', content: [{ type: 'text', text: FINAL }] }] };
        const result = { stopReason: reason, finalText: FINAL };
        await hooks.onRunEnd({ state: final, result }, ctx);
        await beforePublicEnd?.();
        if (abortBeforeRunEnd) controller.abort();
        await listeners.get('run_end')?.({ type: 'run_end', result });
        await channel?.idle();
      },
    };
  }
  const reports = () => proxy.requests.filter(({ path }) => path === passingPath);
  const pending = () => stores.candidates.read();
  const draftPrompt = () => commands.get('evolver-distill')?.({ args: '', cwd: proxy.env.HOME });
  const distillRequests = () => proxy.requests.filter(({ path }) => path === '/conversation/distill');
  const post = async (sessionId, writtenFor, json) => {
    const child = spawn(process.execPath, [COMMAND_SCRIPT, 'commandcode', '--json', 'evolver-distill', '--post', writtenFor], {
      cwd: proxy.env.HOME, env: { ...proxy.env, EVOLVER_SESSION_ID: sessionId }, windowsHide: true,
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
    child.stdin.end(json);
    assert.deepEqual(await once(child, 'close'), [0, null]);
    return JSON.parse(output);
  };
  return { begin, reports, pending, tool, draftPrompt, distillRequests, post, drafts: stores.drafts, outbox: stores.outbox };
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
  const { begin, reports, pending, outbox, draftPrompt, distillRequests } = await fixture(t);
  const run = await begin('cancelled');
  assert.match((await run.execute(PASS)).content[0].text, /exit code 0/i);
  await run.end({ reason: 'interrupted', abort: true });
  await run.end();
  assert.deepEqual(reports(), []);
  assert.deepEqual(await pending(), {});
  assert.equal(await outbox.some(() => true), false);
  assert.match((await draftPrompt()).message, /Nothing to distill/);
  assert.deepEqual(distillRequests(), []);
});

test('an explicit handoff writes a private draft only for the original verified range', async (t) => {
  const { begin, pending, draftPrompt, distillRequests, post, drafts } = await fixture(t);
  const run = await begin('verified-draft');
  assert.match((await run.execute(PASS)).content[0].text, /exit code 0/i);
  assert.match((await draftPrompt()).message, /Finish a verified turn/);
  await run.end({ beforePublicEnd: async () => {
    assert.match((await draftPrompt()).message, /Finish a verified turn/);
  } });
  const { message } = await draftPrompt();
  assert.match(message, /Command Code session ID: verified-draft/);
  const handoff = /\n\n([^\n]+)\n\n(You distill the KEY METHODS[\s\S]*)/.exec(message);
  assert.ok(handoff);
  const [, reference, prompt] = handoff;
  const answer = methodAnswerTo(prompt);
  assert.deepEqual(distillRequests(), []);
  assert.equal((await post('another-session', reference, answer)).ok, false);
  assert.deepEqual(distillRequests(), []);
  assert.ok((await pending())['verified-draft']);
  assert.equal((await post('verified-draft', reference, answer)).ok, true);
  const [request] = distillRequests();
  assert.equal(distillRequests().length, 1);
  assert.equal(request.body.persist, false);
  assert.equal(request.body.publish, false);
  assert.equal(request.body.execution.trace.at(-1).exit, 0);
  assert.equal((await drafts.read()).length, 1);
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
  const { tool, begin, reports, pending, draftPrompt } = await fixture(t, false);
  assert.equal(tool, undefined);
  assert.equal(await draftPrompt(), undefined);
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
