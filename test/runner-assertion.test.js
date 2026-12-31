import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import codex from '../hosts/codex/profile.js';
import { createDriver } from '../lib/agent/driver.js';
import { settingsOf } from '../lib/runtime/settings.js';
import { fileStoresOf } from '../lib/runtime/store/file-stores.js';
import { transcripts } from '../lib/runtime/transcripts.js';
import { checkOutputOf, checkStepOf, DIAGNOSTICS_OMITTED, turnRecordOf } from '../lib/turn/record.js';
import { failureOutputOf, failureReviewDiagnosticOf, stuckQueryOf } from '../lib/stuck-query.js';
import { promptSubmitted, recallForToolResult } from '../lib/app/prompt.js';
import { sessionRecordOf } from '../lib/distill/record.js';
import { workTurnOf } from '../lib/distill/work-turn.js';
import { recallStrategy } from '../lib/recall.js';
import { reviewRequest } from '../lib/app/failure-review.js';
import { recallWhenStuck } from '../lib/app/stuck-recall.js';
import { toolFinished } from '../lib/app/tool-result.js';
import { runBackgroundTasks } from '../lib/app/background.js';
import { ASSET, memoryPorts } from './app/memory-ports.js';

const subject = 'format numeric labels (3)';
const raw = (expected, actual = 'other', name = subject) =>
  'AssertionError: EV1 ' + JSON.stringify(['node', name, expected, actual]);
const digest = s => createHash('sha256').update(s).digest('hex');
const value = 'é'.repeat(700);
const compact = 'AssertionError: EV1# ' + JSON.stringify(['node', subject, digest(value), digest('other')]);
const tail = '\nreport'.repeat(40);

test('the hook log keeps only attributable compact assertions, even without a behavior marker', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'runner-notes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stores = fileStoresOf({ dir, agent: 'codex' });
  const sessionId = 'labels', session = { open: true, turn: 1 };
  await stores.sessions.update(sessionId, () => session);
  const note = { kind: 'shell', command: 'npm test', exit: 1, output: raw(value) };
  const rows = [
    [{ output: raw(value) + '\r\n1 failed' }, compact + '\n1 failed'],
    [{ output: compact, failed: true }, compact],
    [{ output: raw('password=hidden123') }, DIAGNOSTICS_OMITTED],
    [{ output: raw(value) + '\n' + raw(value) }, DIAGNOSTICS_OMITTED],
    [{ output: raw(value) + '\nEVC1 [' }, DIAGNOSTICS_OMITTED],
    [{ behavior: ['bad'] }, DIAGNOSTICS_OMITTED],
    [{ running: true }, DIAGNOSTICS_OMITTED],
    [{ failed: false }, DIAGNOSTICS_OMITTED],
    [{ exit: null, failed: true }, DIAGNOSTICS_OMITTED],
    [{ exit: 0 }, DIAGNOSTICS_OMITTED],
    [{ command: 'echo hello' }, DIAGNOSTICS_OMITTED],
    [{ kind: 'tool' }, DIAGNOSTICS_OMITTED],
    [{ output: DIAGNOSTICS_OMITTED }, DIAGNOSTICS_OMITTED],
    [{ output: '2 passed', exit: 0 }, '2 passed'],
    [{ output: 'TypeError: bad format' }, 'TypeError: bad format'],
  ];
  for (const [fields] of rows) await toolFinished(stores, { sessionId, note: { ...note, ...fields } });
  const stored = await stores.notes.read(sessionId, session);
  assert.doesNotMatch(JSON.stringify(stored), /é|hidden123|other|EVC1/);
  assert.deepEqual(stored.map(row => row.output), rows.map(([, expected]) => expected));
  assert.ok(stored.every(row => !('behavior' in row)));
});

test('capture before clipping, replay and explicitly local queries agree', () => {
  for (const line of [raw(value), compact]) {
    const output = line + '\r\n1 failed' + tail;
    const kept = checkOutputOf(output);
    assert.equal(kept.split('\n')[0], compact);
    assert.equal(checkOutputOf(kept), kept);
    assert.equal(stuckQueryOf({ output }), '');
    assert.equal(stuckQueryOf({ output, localOnly: true, paths: ['test.js'], identifiers: ['extra'] }), compact);
  }
});

test('one failing test can be reported by both a count and its unittest footer', () => {
  const output = '0 passed, 1 failed\nFAIL: case\n' + raw(value) + '\nRan 1 test in 0.1s\nFAILED (failures=1)';
  assert.equal(stuckQueryOf({ output, localOnly: true }), compact);
  for (const bad of ['1 failed\n' + output, output.replace('1 failed', '2 failed'),
    output.replace('failures=1', 'failures=1, errors=1'), output + '\nFAILED (failures=1)']) {
    assert.equal(checkOutputOf(bad), DIAGNOSTICS_OMITTED);
  }
});

test('a single failure may have a runner heading and a summary', () => {
  for (const [runner, summary] of [
    ['unittest', 'FAIL: example\nFAILED (failures=1)'],
    ['pytest', 'FAILED example\n1 failed, 3 passed in 1s'],
    ['node', 'not ok 1 - example\n# pass 3\n# fail 1'],
  ]) {
    const output = raw(value).replace('node', runner) + '\n' + summary;
    assert.equal(stuckQueryOf({ output, localOnly: true }), compact.replace('node', runner));
  }
});

test('byte and character limits include the complete serialized line', () => {
  const exact = 'x'.repeat(2048 - Buffer.byteLength(raw('')));
  assert.equal(checkOutputOf(raw(exact)), compact.replace(digest(value), digest(exact)));
  assert.equal(checkOutputOf(raw(exact + 'x')), DIAGNOSTICS_OMITTED);
  const name = 'x'.repeat(400 - compact.length + subject.length);
  assert.equal(checkOutputOf(raw(value, 'other', name)), compact.replace(subject, name));
  assert.equal(checkOutputOf(raw(value, 'other', name + 'x')), DIAGNOSTICS_OMITTED);
});

test('invalid and conflicting observations cannot survive clipping or become ordinary queries', () => {
  for (const output of [raw('other'), raw(' '), raw('x\n'), raw('password=hidden123'), raw('[redacted]'),
    raw('é'.repeat(1024)), raw('x', 'y', 'a'.repeat(300)), compact + ' ', compact.replace('EV1', 'EV2'),
    compact.replace('node', 'other'), compact.replace(']', ',1]'), compact.replace(digest(value), digest('other')),
    ...[compact, raw(value), 'TypeError: bad', 'FAILED (failures=2)', '1 failed, 1 error', '# fail 0', 'Exit code: 0',
      '✖ first\n✖ second', 'FAIL: first\nFAIL: second', 'FAILED (errors=2)', 'Tests: 2 failed',
      'OK', '2 passed in 1s', DIAGNOSTICS_OMITTED].map(line => line + tail + '\n' + compact)]) {
    assert.equal(checkOutputOf(output), DIAGNOSTICS_OMITTED);
    assert.equal(stuckQueryOf({ output, localOnly: true }), '');
    assert.equal(stuckQueryOf({ output }), '');
  }
});

function rollout(t) {
  // Temporary paths can contain a short Windows alias or a symlink. A trusted fixture needs its real path.
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'codex-session-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions', '2026', '01', '21');
  mkdirSync(dir, { recursive: true });
  const session = randomUUID(), turn = randomUUID();
  const file = join(dir, 'rollout-2026-01-21T01-02-03-' + session + '.jsonl');
  const at = Date.parse('2026-01-21T01:02:05Z');
  const header = { type: 'session_meta', payload: { id: session, cwd: home } };
  const env = { CODEX_HOME: home };
  const hook = (output, callId) => ({
    tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: output, tool_use_id: callId,
    session_id: session, turn_id: turn, transcript_path: file, cwd: home, hook_event_name: 'PostToolUse',
  });
  const event = (payload, exit) => ({
    type: 'event_msg', timestamp: new Date(at - 100).toISOString(),
    payload: { type: 'item_completed', thread_id: session, turn_id: turn, completed_at_ms: at - 100, item: {
      type: 'CommandExecution', command: [join(home, 'pwsh.exe'), '-Command', payload.tool_input.command],
      id: payload.tool_use_id, cwd: pathToFileURL(home).href, status: exit === 0 ? 'completed' : 'failed',
      aggregated_output: payload.tool_response, exit_code: exit,
    } },
  });
  const write = (...events) => writeFileSync(file, [header, ...events].map(row => JSON.stringify(row) + '\n').join(''));
  const read = (payload) => codex.evidence.toolNote(payload, {
    env, hostEvent: 'PostToolUse', startedAt: at,
    transcriptIsCanonical: () => transcripts.isCanonical(payload.transcript_path),
    transcriptSize: () => transcripts.size(payload.transcript_path),
    transcriptHead: () => transcripts.head(payload.transcript_path, 65536),
    transcriptSince: offset => transcripts.readSince(payload.transcript_path, offset),
  });
  return { session, turn, at, home, env, file, hook, event, write, read };
}

test('Codex binds the exact completed command, never a printed status or a future event', t => {
  const { at, home, hook, event, write, read } = rollout(t);
  const payload = hook(raw(value), 'exec-' + randomUUID());
  const row = event(payload, 1);
  write(row);
  assert.equal(read(payload).exit, 1);
  for (const patch of [
    { session_id: randomUUID() }, { turn_id: randomUUID() }, { tool_use_id: 'different' },
    { tool_input: { command: 'npm run test' } }, { cwd: join(home, 'child') },
    { tool_response: raw('different') }, { tool_response: 'Exit code: 1\nOutput:\n' + raw(value) },
    { transcript_path: join(home, 'other.jsonl') },
  ]) assert.equal(read({ ...payload, ...patch }).exit, null);
  const item = row.payload.item;
  for (const patch of [
    { status: 'completed' }, { status: 'in_progress' }, { exit_code: null }, { exit_code: '1' },
    { exit_code: 0 }, { type: 'AgentMessage' }, { command: [item.command[0], '-File', 'npm test'] },
    { command: [join(home, 'other.exe'), '-Command', 'npm test'] }, { command: [...item.command, 'extra'] },
  ]) {
    write({ ...row, payload: { ...row.payload, item: { ...item, ...patch } } });
    assert.equal(read(payload).exit, null);
  }
  for (const rows of [[], [row, row], [{ ...row, timestamp: new Date(at + 100).toISOString() }],
    [{ ...row, payload: { ...row.payload, completed_at_ms: at + 100 } }]]) {
    write(...rows);
    assert.equal(read(payload).exit, null);
  }
  const green = hook('Ran 1 test in 0.25s\n\nOK\n', 'exec-' + randomUUID());
  write(row, event(green, 0));
  assert.equal(read(green).exit, 0);
  assert.equal(codex.evidence.toolNote({ ...payload, tool_response: 'Exit code: 1\nOutput:\n' + raw(value) }).exit, null);
});

test('only an unambiguous check from a complete, trusted Codex session file supplies a verdict', t => {
  const { home, file, hook, event, write, read } = rollout(t);
  const payload = hook(raw(value), 'exec-' + randomUUID());
  for (const command of ['npm test | less', 'npm test && echo done', 'npm test || true', 'echo before; npm test']) {
    const piped = { ...payload, tool_input: { command } };
    write(event(piped, 1));
    assert.equal(read(piped).exit, null);
  }
  write(event(payload, 1));
  const outside = join(home, 'other.jsonl');
  copyFileSync(file, outside);
  assert.equal(read({ ...payload, transcript_path: outside }).exit, null);
  const original = readFileSync(file, 'utf8');
  for (const damaged of [
    original.replace(payload.session_id, randomUUID()), original.trimEnd(), original + '{"partial":',
    original + 'null\n'.repeat(850000),
  ]) {
    writeFileSync(file, damaged);
    assert.equal(read(payload).exit, null);
  }
  const linuxShell = event(payload, 1);
  linuxShell.payload.item.command = [join(home, 'bash'), '-lc', payload.tool_input.command];
  write(linuxShell);
  assert.equal(read(payload).exit, 1);
});

test('only a bound local review probes early and a repeated miss never schedules Hub', async t => {
  for (const [prompt, enabled, exit, expected] of [
    ['Repair numeric labels', true, 1, 1], ['Repair numeric labels', true, null, 0], ['Repair numeric labels', false, 1, 0],
    ['Repair numeric labels', true, 0, 0], ['Repair missing entries', true, 1, 0],
  ]) {
    const { ports, scheduled } = memoryPorts();
    const { session: sessionId, turn: turnId, hook, event, write, env, at } = rollout(t);
    await promptSubmitted({ ...ports, settings: { recall: false } }, { sessionId, turnId, prompt });
    ports.settings = settingsOf({ EVOLVER_FAILURE_REVIEW: enabled ? codex.name : '', EVOLVER_FAILURE_HUB: 'on' }, null, codex);
    ports.identity.agent = codex.name;
    ports.model = { complete: assert.fail };
    const calls = [];
    ports.proxy.request = async (_, path, body) => {
      calls.push({ path, body });
      return { ok: true, data: { recall_source: 'local', assets: [] } };
    };
    const note = { kind: 'shell', command: 'npm test', exit, output: raw('missing entries') + tail };
    const driver = createDriver({ profile: codex, ports, transcripts, env, startedAt: at });
    const rows = [];
    for (const callId of ['a', 'b']) {
      const payload = hook(note.output, callId);
      rows.push(event(payload, exit));
      write(...rows);
      await driver.handle('PostToolUse', payload, { onError: assert.fail });
      if (callId === 'a') assert.equal(calls.length, expected);
    }
    assert.equal(calls.length, expected + Number(enabled && Number.isInteger(exit) && exit !== 0));
    assert.deepEqual(scheduled, []);
    const line = compact.replace(digest(value), digest('missing entries'));
    for (const { path, body } of calls) {
      assert.equal(path, '/asset/fetch-local');
      assert.equal(body.text, line + '\n' + prompt);
      assert.equal(body.context.failure_command, 'npm test');
      assert.equal('runnerCheck' in body || 'runnerCheck' in body.context, false);
      assert.ok(body.context.failure_output.split('\n').includes(line));
    }
    const session = await ports.sessions.read(sessionId);
    assert.equal(reviewRequest(ports, session, compact, note, []), undefined);
  }
});

test('the worker revalidates the full check before reviewing compact evidence', async () => {
  for (const replay of [compact, raw('changed'), 'SyntaxError: broken' + tail + '\n' + compact]) {
    const { ports, scheduled } = memoryPorts();
    const sessionId = 's';
    await promptSubmitted({ ...ports, settings: { recall: false } }, { sessionId, prompt: 'Repair numeric labels' });
    ports.settings = { failureReview: true, failureHub: true };
    const reviewed = [];
    ports.model = { complete: async (_, prompt) => { reviewed.push(JSON.parse(prompt.split('\n').at(-1)).diagnostic); } };
    const lead = { ...ASSET, similarity: 0.52, recall: { source: 'local', trigger_similarity: 0.41 } };
    ports.proxy.request = async (_, path, body) => {
      assert.equal(path, '/asset/fetch-local');
      assert.equal(body.text, compact + '\nRepair numeric labels');
      return { ok: true, data: { recall_source: 'local', assets: [], review_candidates: [lead], local_recall: { injected: 0 } } };
    };
    const note = { kind: 'shell', command: 'npm test', exit: 1, callId: 'a', output: raw(value) };
    await toolFinished(ports, { sessionId, note });
    await recallWhenStuck(ports, { sessionId, note, repeatedLocal: true, waitMs: 1000 });
    assert.equal(scheduled.length, 1);
    assert.doesNotMatch(scheduled[0], /EV1|numeric labels/);
    const session = await ports.sessions.read(sessionId);
    await ports.notes.clear(sessionId, session);
    await toolFinished(ports, { sessionId, note: { ...note, output: replay } });
    await runBackgroundTasks(ports, scheduled);
    assert.deepEqual(reviewed, replay === compact ? [compact] : []);
  }
});

test('a redaction, a malformed marker or a private subject stops every diagnostic route before clipping', async () => {
  for (const output of [
    ...['***', 'REDACTED', '[REDACTED:output]', '<redacted>', '***hidden'].flatMap(mask => [
      raw(mask), raw(value, mask), raw(value, 'other', subject + ' ' + mask),
      mask + tail + '\n' + raw(value), compact + '\n' + mask, compact.replace(subject, mask),
    ]),
    ...['C:\\sandbox\\test.txt', '/home/me/secret.py', 'https://example.com/item'].map(path => raw('x', 'y', subject + ' ' + path)),
    raw('sky', 'fern').replace('EV1 [', 'EVx# ('), raw('sky', 'fern').replace('EV1 ["node"', 'EVx# [null'),
    '  ' + compact, '  ' + compact.replace('EV1', 'EVnext'), '\tEVnext#  invalid',
    'AssertionError: EVx# (' + tail + '\nTypeError: secondary error',
  ]) {
    assert.equal(checkOutputOf(output), DIAGNOSTICS_OMITTED);
    assert.equal(failureOutputOf(output), null);
    assert.equal(failureReviewDiagnosticOf(output, output), '');
    assert.equal(stuckQueryOf({ output }), '');
    assert.equal(stuckQueryOf({ output, localOnly: true }), '');
    const match = await recallStrategy(assert.fail, output, { context: { task: 'Repair numeric labels' } });
    assert.deepEqual(match.ids, []);
  }
});

test('ordinary event and vehicle diagnostics keep the existing paths, even with missing status', () => {
  for (const message of ['calendar rejects duplicate event #2', 'calendar fails to preserve event [date]',
    'event #2 during import', 'event [date] during import', 'EV charging calendar rejects duplicate run',
    'EVA calendar rejects duplicate event']) {
    const output = 'AssertionError: ' + message;
    assert.equal(checkStepOf({ command: 'npm test', exit: null, failed: true }, output).output, output);
    assert.equal(stuckQueryOf({ output }), output);
    assert.equal(failureOutputOf(output), output);
  }
});

const failed = { kind: 'shell', command: 'npm test', exit: 1, failed: true, callId: 'a', output: raw(value) };

async function opened() {
  const memory = memoryPorts();
  const { ports } = memory;
  await promptSubmitted({ ...ports, settings: { recall: false } }, { sessionId: 's', prompt: 'Repair numeric labels' });
  ports.settings = { failureReview: true, failureHub: true };
  ports.model = { complete: assert.fail };
  return { ...memory, session: await ports.sessions.read('s') };
}

test('only a real nonzero verifier exit binds a runner diagnostic to both current and persisted checks', async () => {
  const { ports, session } = await opened();
  for (const patch of [
    ...[undefined, null, 0, '1', true, 0.25, NaN].map(exit => ({ exit })),
    ...['', ' ', 'echo hello', 'npm test || true', 'npm test && echo ok', 'npm test | less', 'npm test; echo done',
      'echo before; npm test', 'npm test && npm run lint'].map(command => ({ command })),
  ]) {
    const note = { ...failed, ...patch };
    assert.equal(reviewRequest(ports, session, compact, note, []), undefined);
    const { command, exit, output } = note;
    const check = { command, exit, failed: true };
    assert.equal(checkStepOf(check, output).output, DIAGNOSTICS_OMITTED);
    const record = turnRecordOf([note]);
    assert.doesNotMatch(JSON.stringify(record), /EV1/);
    const legacy = { kind: 'check', ...check, output };
    for (const step of [legacy, { ...legacy, kind: 'command' }]) {
      const turn = { turn: 1, prompt: session.task, steps: [step] };
      assert.doesNotMatch(JSON.stringify(workTurnOf({ turn: 1, record: turn })), /EV1/);
      assert.doesNotMatch(JSON.stringify(sessionRecordOf({ turns: [turn] })), /EV1/);
    }
  }
  assert.equal(reviewRequest(ports, session, compact, failed, []).context.failure_command, 'npm test');
  const record = turnRecordOf([failed]);
  assert.equal(record.steps[0].output, compact);
  const turn = workTurnOf({ turn: 1, record });
  assert.equal(sessionRecordOf({ turns: [turn] }).record.find(row => row.kind === 'output')?.text, compact);
});

test('live and persisted check identity and status must agree before a local probe', async () => {
  for (const [live, stored] of [
    [{ exit: null }, {}], [{ exit: 2 }, {}], [{}, { exit: undefined }], [{}, { command: 'npm run test' }],
    [{}, { output: raw('different') }], [{}, { callId: 'b' }],
  ]) {
    const { ports, requests, scheduled } = await opened();
    await toolFinished(ports, { sessionId: 's', note: { ...failed, ...stored } });
    await recallWhenStuck(ports, { sessionId: 's', note: { ...failed, ...live }, repeatedLocal: true, waitMs: 1000 });
    assert.deepEqual(requests, []);
    assert.deepEqual(scheduled, []);
  }
});

test('neither the default path nor a stale deferred Hub slot can publish structured evidence', async () => {
  for (const [output, slot] of [
    [raw(value), compact], [raw('x').replace('EV1 [', 'EVx# ('), 'AssertionError: old issue'],
    ['AssertionError: old issue', compact], ['AssertionError: old issue', '   EVnext# bad fields'],
  ]) {
    const { ports, requests, scheduled, session } = await opened();
    const note = { ...failed, output };
    await toolFinished(ports, { sessionId: 's', note });
    if (output !== 'AssertionError: old issue') await recallWhenStuck(ports, { sessionId: 's', note, waitMs: 1000 });
    await ports.sessions.update('s', state => ({ ...state, stuckQueries: [slot] }));
    await recallForToolResult(ports, { sessionId: 's', turn: session.turn, sessionEpoch: session.sessionEpoch,
      failure: { slot: 0, callId: 'a' } });
    assert.deepEqual(requests, []);
    assert.deepEqual(scheduled, []);
  }
});

test('the shared lookup requires the original check and refuses markers repeated in a prompt or context', async () => {
  const { ports, session } = await opened();
  const { context, text } = reviewRequest(ports, session, compact, failed, []);
  for (const runnerCheck of [null, { command: 'npm test', exit: null }, { command: 'npm test | less', exit: 1 },
    { command: 'npm run test', exit: 1 }, { command: 'npm test', exit: 0 }]) {
    const match = await recallStrategy(assert.fail, text, { context, runnerCheck, localOnly: true });
    assert.deepEqual(match.ids, []);
  }
  for (const context of [{ task: compact }, { title: raw(value) }, { recent_turns: [{ text: compact }] }]) {
    const match = await recallStrategy(assert.fail, 'Find a method for numeric labels', { context });
    assert.deepEqual(match.ids, []);
  }
});

test('a structured review must quote informative words inside the subject, including escaped input', async () => {
  const name = 'format numeric labels "trim zeros"';
  const output = raw(value, 'other', name);
  for (const [failure, expected] of [
    ['AssertionError: EV1#', false], [digest(value) + '","' + digest('other'), false], ['"node","format', false],
    ['format numeric', true], ['labels \\"trim zeros\\"', true], ['labels "trim zeros"', true],
  ]) {
    const { ports, scheduled } = await opened();
    const lead = { ...ASSET, similarity: 0.52, recall: { source: 'local', trigger_similarity: 0.41 } };
    ports.proxy.request = async (_method, path) => {
      assert.equal(path, '/asset/fetch-local');
      return { ok: true, data: { recall_source: 'local', assets: [], review_candidates: [lead], local_recall: { injected: 0 } } };
    };
    const answer = JSON.stringify({ active: 'Repair numeric labels', failure, step: 'Wrap the client in a singleton' });
    ports.model = { complete: async () => ({ answer }) };
    const note = { ...failed, output };
    await toolFinished(ports, { sessionId: 's', note });
    await recallWhenStuck(ports, { sessionId: 's', note, repeatedLocal: true, waitMs: 1000 });
    assert.equal(scheduled.length, 1);
    await runBackgroundTasks(ports, scheduled);
    assert.equal(!!(await ports.sessions.read('s')).waiting, expected, failure);
  }
});
