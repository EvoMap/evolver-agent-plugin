// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import codex from '../hosts/codex/profile.js';
import { distillationOf } from '../lib/app/distill-run.js';
import { reviewKey, reviewRequest } from '../lib/app/failure-review.js';
import { recallWhenStuck } from '../lib/app/stuck-recall.js';
import { toolFinished } from '../lib/app/tool-result.js';
import { workTurnOf } from '../lib/distill/work-turn.js';
import { recallStrategy } from '../lib/recall.js';
import { settingsOf } from '../lib/runtime/settings.js';
import { fileStoresOf } from '../lib/runtime/store/file-stores.js';
import { stuckQueryOf } from '../lib/stuck-query.js';
import { DIAGNOSTICS_OMITTED, turnRecordOf } from '../lib/turn/record.js';

const sha = value => createHash('sha256').update(value).digest('hex');
const details = ['pytest', 'render decimal currency with optional sign', 'visible', 'absent'];
const raw = 'AssertionError: EV1 ' + JSON.stringify(details);
const compact = 'AssertionError: EV1# ' + JSON.stringify([...details.slice(0, 2), ...details.slice(2).map(sha)]);
const family = sha('currency sign');
const rows = [['a'.repeat(64), sha('positive'), sha(compact)], ['b'.repeat(64), sha('positive'), null]];
const red = [family, sha(compact), rows];
const green = [family, null, rows.map(([axis, context]) => [axis, context, null])];
const marker = tuple => 'EVC1 ' + JSON.stringify(tuple);
const command = 'python -m pytest';
const prompt = 'Fix decimal currency rendering. Keep the optional sign.';
const session = { prompt, task: prompt, isTyped: true, open: true, turn: 1 };
const enabled = { EVOLVER_FAILURE_REVIEW: codex.name };
const ports = { identity: { agent: codex.name }, settings: settingsOf(enabled, null, codex), model: { complete: assert.fail } };
const requestOf = note => reviewRequest(ports, session, compact, note, []);
const failure = { kind: 'shell', command, callId: 'a', exit: 1, output: marker(red) + '\r\n' + raw + '\r\n1 failed, 1 passed' };
const success = { kind: 'shell', command, callId: 'b', exit: 0, output: '2 passed\n' + marker(green) };
const learn = (before, after, source = 'observed') => {
  const record = turnRecordOf([before, { kind: 'edit', paths: ['currency.py'] }, after]);
  const turn = workTurnOf({ turn: 1, prompt, record, answer: 'Verified both currency formats.' });
  return distillationOf({ source, turns: [JSON.parse(JSON.stringify(turn))] });
};

test('observed contrast survives redaction and clipping only as local execution evidence', () => {
  const { session, prompt: modelPrompt } = learn(failure, success);
  assert.deepEqual(session.trace.map(x => x.behavior), [red, green]);
  assert.ok(session.record.some(x => x.text === compact));
  for (const text of [JSON.stringify(session.record), modelPrompt]) {
    assert.ok(!text.includes('EVC1'));
    assert.ok(!text.includes(family));
  }
});

test('Codex keeps a local-only contrast bound to the same review across disk round trips', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'observed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stores = fileStoresOf({ dir, agent: 'codex' });
  const sessionId = 'currency';
  await stores.sessions.update(sessionId, () => session);
  for (const note of [failure, success]) await toolFinished(stores, { sessionId, note });
  const notes = await stores.notes.read(sessionId, session);
  assert.ok(!JSON.stringify(notes).includes('EVC1'));
  assert.ok(!JSON.stringify(notes).includes('visible'));
  assert.deepEqual(learn(...notes).session.trace.map(x => x.behavior), [red, green]);
  assert.equal(stuckQueryOf(failure), '');
  assert.equal(stuckQueryOf({ ...failure, localOnly: true }), compact);
  const request = requestOf(notes[0]);
  assert.deepEqual(request, requestOf(failure));
  assert.equal(request.text, compact + '\n' + prompt);
  assert.equal(request.context.failure_output, compact);
  assert.deepEqual(request.context.failure_behavior, red);
  const method = { ids: ['currency'], text: '1. Adjust the formatting operation.' };
  const key = await reviewKey(request, method);
  assert.equal(key, await reviewKey(requestOf(failure), method));
  assert.notEqual(key, await reviewKey(requestOf({ ...failure, output: raw }), method));
  const other = { ...ports, identity: { agent: 'other' }, settings: settingsOf(enabled, null, { name: 'other' }) };
  assert.equal(reviewRequest(other, session, compact, failure, []), undefined);
});

test('a behavior cannot bypass command binding, turn into an ordinary lookup, or escape local review', async () => {
  const request = requestOf(failure);
  assert.deepEqual(request.context.failure_behavior, red);
  const { text, context, runnerCheck } = request;
  for (const [query, body, check, localOnly] of [
    [text, context, runnerCheck, false],
    [text, context, { command, exit: 1 }, true],
    [text, { ...context, failure_behavior: green }, runnerCheck, true],
    [text, { ...context, failure_behavior: undefined }, runnerCheck, true],
    [text, { ...context, failure_review: 'other' }, runnerCheck, true],
    [prompt, { task: prompt, failure_behavior: red }, undefined, false],
  ]) {
    const traces = [];
    const result = await recallStrategy(assert.fail, query, { context: body, localOnly, runnerCheck: check, onTrace: trace => traces.push(trace) });
    assert.deepEqual(result.ids, []);
    assert.deepEqual(traces, [{ outcome: 'skipped', recalled: 0 }]);
  }
});

test('a malformed marker never falls through to a plain assertion or a second lookup', () => {
  const [a, b] = rows;
  const bad = [
    marker(red) + '\n' + marker(red),
    marker(red).replace('EVC1 ', 'EVC2 '), marker(red).replace('EVC1 ', 'evc1 '),
    marker(red).replace('EVC1 ', 'EVC1  '), ' EVC1 ' + JSON.stringify(red),
    marker(red).slice(0, -1), marker(red) + ' ', 'EVC1 ' + 'x'.repeat(4100),
    marker(green), marker([family, sha(raw), rows]), marker([family.toUpperCase(), sha(compact), rows]),
    ...[[a], [b, a], [a, a, b], [a, [b[0], b[1], sha(raw)]], [a, ['plaintext', b[1], null]],
      [a, [b[0], b[1], null, 'extra']], [[a[0], a[1], sha(raw)], b], [a, [b[0], b[1], 1]],
      [a, ...Array.from({ length: 12 }, (_, i) => [b[0], i.toString(16).padStart(64, '0'), null])],
    ].map(cases => marker([family, sha(compact), cases])),
  ];
  for (const line of bad) {
    const note = { ...failure, output: line + '\n' + 'progress\n'.repeat(500) + compact };
    assert.equal(stuckQueryOf({ ...note, localOnly: true }), '');
    assert.equal(requestOf(note), undefined);
    assert.equal(turnRecordOf([note]).steps[0].output, DIAGNOSTICS_OMITTED);
  }
});

test('a successful control must have an attributable zero exit with no failure or conflict', () => {
  for (const change of [
    { exit: null }, { exit: 1 }, { failed: true }, { command: command + ' | tail' },
    { output: marker(green) + '\n1 failed' }, { output: marker(green) + '\nFAILED tests/check.py' },
    { output: marker(green) + '\n  TypeError: broken' }, { output: marker(green) + '\n' + raw },
    { output: marker(green) + '\nProcess exited with code 1' }, { output: marker(red) },
  ]) {
    const note = { ...success, ...change };
    assert.equal(turnRecordOf([note]).steps[0].output, DIAGNOSTICS_OMITTED, JSON.stringify(change).slice(0, 28));
  }
  for (const change of [{ exit: null }, { exit: 0 }, { command: 'echo test' }, { command: command + ' | tail' }, { running: true }]) {
    const note = { ...failure, ...change };
    assert.equal(requestOf(note), undefined);
    assert.equal(turnRecordOf([note]).steps[0]?.behavior, undefined);
  }
  assert.deepEqual(learn(failure, success, 'agent_reported').session.trace.map(x => x.behavior), [undefined, undefined]);
});

test('a stale or contradictory saved observation cannot regain evidence on read', () => {
  const record = turnRecordOf([failure, success]);
  for (const [index, behavior] of [[0, green], [1, red], [0, [family, sha(raw), rows]], [0, null]]) {
    const step = { ...record.steps[index], behavior };
    const range = { source: 'observed', turns: [{ turn: 1, prompt, steps: [step] }] };
    const { session } = distillationOf(range);
    assert.equal(session.trace[0].behavior, undefined);
    assert.equal(session.turns[0].steps[0].output, DIAGNOSTICS_OMITTED);
  }
});

test('the largest contrast is kept before clipping but is not echoed into model text', () => {
  const many = [...rows, ...Array.from({ length: 10 }, (_, i) => ['c'.repeat(64), i.toString(16).padStart(64, '0'), sha(String(i))])];
  const tuple = [family, sha(compact), many];
  const line = marker(tuple);
  const note = { ...failure, output: line + '\n' + raw + '\n' + 'progress\n'.repeat(900) + '11 failed, 1 passed' };
  const { session } = learn(note, success);
  assert.deepEqual(session.trace[0].behavior, tuple);
  assert.equal(session.record.find(x => x.kind === 'output').text, compact);
  assert.ok(Buffer.byteLength(session.turns[0].steps[0].output) <= 2048);
  assert.deepEqual(requestOf(note).context.failure_behavior, tuple);
  const echo = prompt + '\n' + line;
  const replay = distillationOf({
    source: 'observed', lead: { task: echo }, turns: [{ ...session.turns[0], prompt: echo, answer: echo, correction: echo }],
  }, { focus: echo });
  assert.doesNotMatch(replay.prompt, /EVC1/);
  assert.ok(!replay.prompt.includes(family));
  assert.ok(replay.prompt.includes(prompt));
});

test('matching command, exit and focus cannot hide a lost or changed stored contrast', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lost-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stores = fileStoresOf({ dir, agent: codex.name });
  for (const [sessionId, behavior] of [['lost', undefined], ['changed', [sha('unrelated'), sha(compact), rows]]]) {
    await stores.sessions.update(sessionId, () => session);
    await stores.notes.append(sessionId, { ...failure, output: compact, behavior }, session);
    // There is intentionally no network, clock or model provider. A mismatch
    // must return before crossing any such boundary.
    assert.equal(await recallWhenStuck({ ...ports, ...stores }, { sessionId, note: failure, repeatedLocal: true }), '');
  }
});

test('pytest totals require exactly the measured passes and failures, without relaxing plain EV1', () => {
  const four = [...rows, ['c'.repeat(64), sha('negative'), sha('other failure')], ['d'.repeat(64), sha('negative'), null]];
  const tuple = [family, sha(compact), four];
  const report = '2 failed, 2 passed in 0.03s';
  const body = ['F.F.                    [100%]', compact, marker(tuple)].join('\n');
  for (const suffix of ['', report, '======= ' + report + ' =======']) {
    const note = { ...failure, output: body + '\n' + suffix };
    assert.deepEqual(requestOf(note)?.context.failure_behavior, tuple);
    const { session } = learn(note, success);
    assert.deepEqual(session.trace[0].behavior, tuple);
    assert.ok(session.record.some(x => x.text === compact));
  }
  assert.equal(requestOf({ ...failure, output: compact + '\n' + report }), undefined);
  for (const summary of ['1 failed, 2 passed', '2 failed, 1 passed', '1 failed', '2 passed', '2 failed, 2 passed, 1 error',
    report + '\n' + report, report + '\nFAILED test_name', '=== FAILURES ===\n' + report, 'TypeError: other\n' + report,
    'FAILED (failures=1)\n' + report, report + '\n1 failed', 'E   assert 1 == 2\n' + report,
    '>   assert 1 == 2\n' + report, 'Traceback (most recent call last):\n' + report,
    'tests/test_render.py:83: AssertionError\n' + report, '=== short test summary info ===\n' + report]) {
    const note = { ...failure, output: body + '\n' + summary };
    assert.equal(requestOf(note), undefined, summary);
    assert.equal(turnRecordOf([note]).steps[0].output, DIAGNOSTICS_OMITTED, summary);
  }
  for (const summary of ['1 passed', '3 passed', '2 passed\n2 passed', '2 passed, 1 skipped']) {
    const note = { ...success, output: marker(green) + '\n' + summary };
    assert.equal(turnRecordOf([note]).steps[0].output, DIAGNOSTICS_OMITTED, summary);
  }
  const controls = [family, null, four.map(([axis, context]) => [axis, context, null])];
  for (const suffix of ['', '4 passed in 0.04s']) {
    const note = { ...success, output: '....    [100%]\n' + marker(controls) + '\n' + suffix };
    assert.deepEqual(learn(failure, note).session.trace[1].behavior, controls);
  }
});
