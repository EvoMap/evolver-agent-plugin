import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import evolverPi from '../../../hosts/pi/dist/plugin.mjs';
import { memoryPorts, PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { DRAFTED } from '../../app/work-turns.js';
import { nativeModel } from './model-fixture.js';

const SESSION = 'pi-native-session';
const RECIPE_MARKER = '[Evolution Memory] Recipe: Stabilise flaky redis connection retries';
const user = (content) => ({ role: 'user', content, timestamp: 1 });
const assistant = (text, stopReason = 'stop') => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason });

async function piHost(t, native) {
  const root = mkdtempSync(join(tmpdir(), 'evolver-pi-test-'));
  const callbacks = new Map();
  const commands = new Map();
  const notices = [];
  const env = { PI_CODING_AGENT_DIR: root, EVOLVER_AUTO_DISTILL: 'off' };
  const ctx = {
    cwd: root,
    sessionManager: { getSessionId: () => SESSION },
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: { notify: (text, kind) => notices.push({ text, kind }) },
    ...native?.ctx,
  };
  const { ports, requests, queued } = memoryPorts({
    assets: [],
    recipes: ({ q }) => q?.includes('redis') ? [RECIPE] : [],
    stepAssets: RECIPE_STEPS,
    ...(native && { distillAnswer: DRAFTED }),
  });
  const pi = {
    on: (name, handler) => callbacks.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
    getThinkingLevel: () => native?.variant ?? 'off',
    getAllTools: () => ['bash', 'powershell'].map((name) => ({ name, sourceInfo: { source: 'builtin', path: `builtin:${name}` } })),
  };
  const emit = (type, event = {}) => callbacks.get(type)?.({ type, ...event }, ctx);
  t.after(async () => {
    try { await emit('session_shutdown'); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const overrides = { ...ports };
  if (native) delete overrides.model;
  await evolverPi(pi, { env, overrides });
  assert.ok(callbacks.has('agent_settled'), 'the resident extension registered its native lifecycle');
  await emit('session_start');
  const context = async (messages) => (await emit('context', { messages }))?.messages ?? messages;
  const start = async (prompt = PROMPT) => {
    await emit('before_agent_start', { prompt, messageType: 'user', systemPrompt: 'Base instructions.' });
    await emit('agent_start');
    await emit('message_start', { message: user(prompt) });
    return context([user(prompt)]);
  };
  const answer = async (stopReason = 'stop') => {
    const { provider, id: model, api } = ctx.model ?? {};
    const message = { ...assistant('The native Redis retry check finished.', stopReason), provider, model, api };
    await emit('message_end', { message });
    await emit('turn_end', { turnIndex: 0, message });
    await emit('agent_end', { messages: [user(PROMPT), message] });
  };
  const command = (name, args = '') => commands.get(name)?.handler(args, ctx);
  return { emit, context, start, answer, ports, requests, queued, command, notices, candidates: () => ports.candidates.read() };
}

function shell(id, command, toolName = 'powershell', parentToolCallId) {
  const tool = { toolName, toolCallId: id, ...(parentToolCallId && { parentToolCallId }) };
  return {
    start: (host) => host.emit('tool_execution_start', { ...tool, args: { command } }),
    result: (host, exit, input = command) => host.emit('tool_result', {
      ...tool, input: { command: input }, structuredContent: { exit_code: exit }, isError: exit !== 0,
    }),
    end: (host, exit, { output = 'Fixture command finished.', ...receipt } = {}) => host.emit('tool_execution_end', {
      ...tool, durationMs: 15, isError: exit !== 0,
      result: { structuredContent: { exit_code: exit }, content: [{ type: 'text', text: output }] },
      ...receipt,
    }),
  };
}

async function assertNoWork(host) {
  assert.deepEqual(host.queued, []);
  assert.deepEqual(await host.candidates(), {});
}

async function pass(host, command = 'node --test fixture-pass.cjs') {
  const check = shell('pass', command);
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  await host.answer();
  await host.emit('agent_settled', { aborted: false });
}

test('Pi distills a Recipe-backed passing turn into one private local draft on the captured account', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  const messages = await host.start();
  assert.ok(messages.some((message) => String(message.content).includes(RECIPE_MARKER)));
  await pass(host);
  const range = (await host.candidates())[SESSION];
  assert.deepEqual(range.model.selection, {
    providerId: native.ctx.model.provider, modelId: native.ctx.model.id, variant: native.variant,
  });
  assert.doesNotMatch(JSON.stringify(range), /private-fixture-key|private-account/);

  await host.command('evolver-distill', 'bounded Redis retries');
  assert.equal(native.calls.length, 1);
  const [request] = host.requests.filter(({ path }) => path === '/conversation/distill');
  assert.equal(request.body.persist, false);
  assert.equal(request.body.publish, false);
  assert.ok(request.body.record.some(({ kind, text }) => kind === 'check' && text.includes('fixture-pass.cjs')));
  assert.doesNotMatch(JSON.stringify(request.body), /private-fixture-key|private-account/);
  assert.equal(host.requests.some(({ path }) => path === '/asset/submit'), false);
  const drafts = await host.ports.drafts.read();
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].sessionId, SESSION);
  assert.equal((await host.ports.sessions.read(SESSION)).turn, 1);
  assert.match(host.notices.at(-1)?.text ?? '', /into a draft/);
});

test('Pi removes Cookie credentials from recorded verification and its distillation prompt', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  await host.start();
  const command = 'npm test -- --header="Cookie: sid=opaqueFixtureSession"';
  const check = shell('cookie-check', command);
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  const { provider, id: model, api } = native.ctx.model;
  const message = {
    ...assistant('The check passed.\nCookie: token=opaqueFixtureToken; route=opaqueFixtureAccount\nNo other changes.'),
    provider, model, api,
  };
  await host.emit('message_end', { message });
  await host.emit('agent_end', { messages: [user(PROMPT), message] });
  await host.emit('agent_settled', { aborted: false });

  const range = (await host.candidates())[SESSION];
  assert.doesNotMatch(JSON.stringify(range), /opaqueFixture(?:Session|Token|Account)/);
  assert.match(range.turns[0].answer, /No other changes/);
  assert.equal(range.turns[0].steps[0].exit, 0);
  await host.command('evolver-distill');
  assert.equal(native.calls.length, 1);
  assert.doesNotMatch(JSON.stringify(native.calls[0].context), /opaqueFixture(?:Session|Token|Account)/);
  assert.doesNotMatch(JSON.stringify(host.requests.filter(({ path }) => path === '/conversation/distill')),
    /opaqueFixture(?:Session|Token|Account)/);
});

test('Pi keeps the candidate and sends no distill request after the selected account changes', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  await host.start();
  await pass(host);
  const before = (await host.candidates())[SESSION];
  assert.ok(before?.model);
  native.auth.apiKey = 'different-fixture-account';

  await host.command('evolver-distill', 'bounded Redis retries');
  assert.equal(native.calls.length, 0);
  assert.equal(host.requests.some(({ path }) => path === '/conversation/distill'), false);
  assert.deepEqual(await host.ports.drafts.read(), []);
  const after = (await host.candidates())[SESSION];
  assert.deepEqual(after?.turns, before.turns);
  assert.match(host.notices.at(-1)?.text ?? '', /blocked|unavailable/i);
});

test('Pi does not merge evidence from two accounts into a range and can distill on the original account', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  await host.start();
  await pass(host);
  const before = (await host.candidates())[SESSION];
  const original = native.auth.apiKey;

  native.auth.apiKey = 'different-fixture-account';
  await host.start('Diagnose a different Redis retry case');
  await pass(host, 'node --test fixture-other-account.cjs');
  assert.deepEqual((await host.candidates())[SESSION].turns, before.turns);

  native.auth.apiKey = original;
  await host.command('evolver-distill', 'bounded Redis retries');
  assert.equal(native.calls.length, 1);
  assert.equal(native.calls[0].options.apiKey, original);
  assert.doesNotMatch(JSON.stringify(host.requests.filter(({ path }) => path === '/conversation/distill')), /fixture-other-account/);
  assert.equal((await host.ports.drafts.read()).length, 1);
});

test('Pi will not distill a passing turn that used two different routes', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  await host.start();
  native.ctx.model.id = 'fixture-other-model';
  await host.context([user(PROMPT)]);
  await pass(host);
  const before = (await host.candidates())[SESSION];
  assert.ok(before);

  await host.command('evolver-distill');
  assert.deepEqual(native.calls, []);
  assert.equal(host.requests.some(({ path }) => path === '/conversation/distill'), false);
  assert.deepEqual(await host.ports.drafts.read(), []);
  assert.deepEqual((await host.candidates())[SESSION]?.turns, before.turns);
  assert.match(host.notices.at(-1)?.text ?? '', /blocked|unavailable/i);
});

test('Pi blocks distillation after the account changed at settle, even if it is restored before the command', async (t) => {
  const native = nativeModel();
  const host = await piHost(t, native);
  await host.start();
  const original = native.auth.apiKey;
  native.auth.apiKey = 'different-fixture-account';
  await pass(host);
  const settled = (await host.candidates())[SESSION];
  assert.ok(settled);

  native.auth.apiKey = original;
  await host.command('evolver-distill');
  assert.deepEqual(native.calls, []);
  assert.equal(host.requests.some(({ path }) => path === '/conversation/distill'), false);
  assert.deepEqual(await host.ports.drafts.read(), []);
  assert.deepEqual((await host.candidates())[SESSION]?.turns, settled.turns);
  assert.match(host.notices.at(-1)?.text ?? '', /blocked|unavailable/i);
});

test('Pi delivers the Recipe once per model request and drops it before the next prompt', async (t) => {
  const host = await piHost(t);
  const first = await host.start();
  assert.equal(first.length, 2);
  assert.equal(first[1].role, 'custom');
  assert.ok(first[1].content.includes(RECIPE_MARKER));

  const messages = [user(PROMPT), assistant('I will check the fixture.', 'toolUse')];
  const original = structuredClone(messages);
  const again = await host.context(messages);
  assert.equal(again.length, 3);
  assert.equal(again[2].content, first[1].content);
  assert.deepEqual(messages, original);
  assert.equal(host.requests.filter(({ path }) => path === '/recipe/search').length, 1);

  await host.answer();
  await host.emit('agent_settled', { aborted: false });
  assert.deepEqual(await host.context(messages), original);
  const next = 'Explain a CSS colour.';
  assert.deepEqual(await host.start(next), [user(next)]);
});

test('Pi pairs native exit codes by call ID and preserves check order across reversed tool completions', async (t) => {
  const host = await piHost(t);
  await host.start();
  const failed = shell('first', 'node --test fixture-first.cjs');
  const passed = shell('second', 'node --test fixture-second.cjs', 'bash');
  await failed.start(host);
  await passed.start(host);
  await passed.result(host, 0);
  await passed.end(host, 0);
  await failed.result(host, 1);
  await failed.end(host, 1);
  await host.answer();
  await assertNoWork(host);
  await host.emit('agent_settled', { aborted: false });
  await host.emit('agent_settled', { aborted: false });

  const { turns } = (await host.candidates())[SESSION];
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].steps.map(({ command, exit, failed }) => [command, exit, failed]), [
    ['node --test fixture-first.cjs', 1, true], ['node --test fixture-second.cjs', 0, false],
  ]);
  assert.deepEqual(host.queued.map(({ report }) => [report.asset_id, report.outcome]), [
    ['sha256:step1', 'success'], ['sha256:step2', 'success'],
  ]);
});

test('Pi records failed test evidence when the native turn completes normally', async (t) => {
  const host = await piHost(t);
  await host.start();
  const check = shell('fail', 'node --test fixture-fail.cjs', 'bash');
  await check.start(host);
  await check.result(host, 1);
  await check.end(host, 1);
  await host.answer();
  await host.emit('agent_settled', { aborted: false });

  const [{ steps: [result] }] = (await host.candidates())[SESSION].turns;
  assert.equal(result.exit, 1);
  assert.equal(result.failed, true);
  assert.deepEqual(host.queued.map(({ report }) => [report.outcome, report.evidence.check.passed]), [
    ['failed', false], ['failed', false],
  ]);
});

test('a Pi cancellation after a test passes creates no report or candidate', async (t) => {
  const host = await piHost(t);
  await host.start();
  const check = shell('pass', 'node --test fixture-pass.cjs');
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  await host.answer();
  await assertNoWork(host);
  await host.emit('agent_settled', { aborted: true });
  await host.emit('session_shutdown');
  await assertNoWork(host);
});

test('Pi shutdown before a settled event does not turn an earlier pass into evidence', async (t) => {
  const host = await piHost(t);
  await host.start();
  const check = shell('pass', 'node --test fixture-pass.cjs');
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  await host.answer();
  await host.emit('session_shutdown');
  await host.emit('agent_settled', { aborted: false });
  await assertNoWork(host);
});

test('Pi retries a refused candidate write without losing the settled turn or duplicating reports', async (t) => {
  const host = await piHost(t);
  await host.start();
  const { turnId, turn } = await host.ports.sessions.read(SESSION);
  assert.ok(turnId);
  const command = 'node --test fixture-pass.cjs';
  const check = shell('pass', command);
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  await host.answer();

  const { candidates, sessions } = host.ports;
  const update = candidates.update;
  let refused = false;
  t.mock.method(candidates, 'update', (...args) => {
    if (!refused) {
      refused = true;
      throw Object.assign(new Error('fixture candidate write failed once'), { code: 'EIO' });
    }
    return update(...args);
  });
  await host.emit('agent_settled', { aborted: false });

  assert.equal(refused, true);
  const [{ steps }] = (await host.candidates())[SESSION].turns;
  assert.deepEqual(steps, [{ kind: 'check', command, exit: 0, failed: false }]);
  const stored = await sessions.read(SESSION);
  assert.equal(stored.turnId, turnId);
  assert.equal(stored.turn, turn);
  assert.equal(stored.open, false);
  assert.deepEqual(host.queued.map(({ report }) => [report.asset_id, report.outcome]), [
    ['sha256:step1', 'success'], ['sha256:step2', 'success'],
  ]);
});

test('a new user message within an unsettled Pi run drops the earlier Recipe and evidence', async (t) => {
  const host = await piHost(t);
  await host.start();
  const check = shell('pass', 'node --test fixture-pass.cjs');
  await check.start(host);
  await check.result(host, 0);
  await check.end(host, 0);
  const steering = user('Change the task to explaining a CSS colour.');
  await host.emit('message_start', { message: steering });
  const messages = [user(PROMPT), steering];
  assert.deepEqual(await host.context(messages), messages);
  await host.answer();
  await host.emit('agent_settled', { aborted: false });
  await assertNoWork(host);
});

test('a passed Pi check cannot verify a later check without attributable evidence', async (t) => {
  const cases = [
    ['wrong receipt ID', { receipt: { toolCallId: 'unmatched' } }],
    ['modified command', { executed: 'node --test fixture-other.cjs' }],
    ['missing execution duration', { receipt: { durationMs: undefined } }],
    ['test piped to another command', {
      command: 'node --test fixture-second.cjs | Select-Object -Last 20',
      receipt: { output: '# pass 1\n# fail 0' },
    }],
    ['nested command rewritten into a check', {
      command: 'node --version', executed: 'node --test fixture-second.cjs', parentToolCallId: 'outer',
    }],
  ];
  for (const [name, { command = 'node --test fixture-second.cjs', executed, parentToolCallId, receipt }] of cases) await t.test(name, async (t) => {
    const host = await piHost(t);
    await host.start();
    const passed = shell('first', 'node --test fixture-first.cjs');
    const later = shell('second', command, 'powershell', parentToolCallId);
    await passed.start(host);
    await passed.result(host, 0);
    await passed.end(host, 0);
    await later.start(host);
    await later.result(host, 0, executed);
    await later.end(host, 0, receipt);
    await host.answer();
    await host.emit('agent_settled', { aborted: false });
    await assertNoWork(host);
  });
});
