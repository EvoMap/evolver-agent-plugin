// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import test from 'node:test';
import { distillationOf } from '../lib/app/distill-run.js';
import { gateOf, isEpisodeReady } from '../lib/distill/gate.js';
import { isWorkTurn, workTurnOf } from '../lib/distill/work-turn.js';
import { turnRecordOf } from '../lib/turn/record.js';

const command = 'python -m pytest tests';
const green = { kind: 'shell', command, exit: 0, output: '2 passed in 0.04s' };
const red = { ...green, exit: 1, output: '1 failed, 1 passed in 0.05s' };
const edit = { kind: 'edit', paths: ['render.py'] };
const check = { ...green, command: 'python -m pytest --evolver-probes check tests', output: 'Evolver probes passed 2\n2 passed in 0.04s' };
const record = { ...green, command: 'python -m pytest --evolver-probes=record tests', output: 'Evolver probes recorded 2' };
const turn = (turn, ...notes) => workTurnOf({ turn, prompt: 'Fix rendering.', record: turnRecordOf(notes) });
const fixed = [red, edit, green];

function blocked(turns) {
  for (const explicit of [false, true]) {
    assert.equal(gateOf(turns, { needsAmount: !explicit }).passed, false);
    assert.equal(distillationOf({ turns }, { explicit }).gate.passed, false);
  }
  assert.equal(isEpisodeReady(turns), false);
}

test('supplementary checks and recording never substitute for the ordinary verification', () => {
  for (const probe of [check, record]) {
    const only = turnRecordOf([probe]);
    assert.equal(isWorkTurn(only), true);
    assert.deepEqual(only.checks, []);
    assert.deepEqual(turnRecordOf([green, probe]).checks.map(row => row.command), [command]);
    blocked([turn(1, probe)]);
    blocked([turn(1, red), turn(2, edit), turn(3, probe)]);
    blocked([turn(1, red, green, edit, probe)]);
  }
  blocked([turn(1, ...fixed, record)]);
  blocked([turn(1, record), turn(2, ...fixed)]);
  blocked([turn(1, ...fixed, check), turn(2, record)]);
  const elsewhere = { ...check, command: check.command + '/other' };
  blocked([turn(1, record), turn(2, ...fixed, elsewhere)]);
  blocked([turn(1, record, { ...record, command: record.command + '/other' }), turn(2, ...fixed, check)]);
  assert.equal(gateOf([turn(1, record, { ...record, command: record.command + '/other' }),
    turn(2, ...fixed, check, elsewhere)]).tier, 'verified');
  const turns = [turn(1, record), turn(2, ...fixed), turn(3, check)];
  const { gate, session } = distillationOf({ turns });
  assert.equal(gate.tier, 'verified');
  assert.equal(gate.episodes, 1);
  assert.deepEqual(session.trace.map(row => row.command), [command, command]);
  assert.deepEqual(session.record.filter(row => row.kind === 'check').map(row => row.text), [command, command]);
});

test('incomplete and clipped probe evidence cannot silently become a passing verification', () => {
  const pending = { ...check, running: true, callId: 'pending' };
  const padding = 'progress\n'.repeat(45);
  for (const notes of [
    [pending],
    [{ ...check, output: '1 skipped\n' + padding + check.output }],
    [{ ...check, output: check.output + '\n' + padding + check.output }],
    [{ ...check, command: 'pytest ' + 'a'.repeat(2100) + ' --evolver-probes check' }, green],
    [{ ...check, exit: 1 }, ...Array(60).fill(green)],
  ]) blocked([turn(1, ...fixed, ...notes)]);
  assert.equal(gateOf([turn(1, ...fixed, pending, { ...check, callId: pending.callId })]).tier, 'verified');
  assert.equal(gateOf([turn(1, ...fixed, { ...check, output: check.output + '\n' + padding })]).tier, 'verified');
});

test('a failed or stale probe needs the same successful check after ordinary verification of the latest edit', () => {
  const failed = { ...check, exit: 1, output: 'Evolver probes failed' };
  const other = { ...check, command: check.command + '/other' };
  const lint = { ...green, command: 'ruff check .' };
  for (const notes of [
    [...fixed, failed, lint],
    [...fixed, failed, green, other],
    [...fixed, failed, record],
    [...fixed, check, edit, green],
    [red, edit, check, green],
    [red, edit, check, green, other],
    [...fixed, check, failed],
  ]) blocked([turn(1, ...notes)]);
  blocked([turn(1, ...fixed, failed), turn(2, edit, green), turn(3, other)]);
  const turns = [turn(1, ...fixed, failed), turn(2, edit, green), turn(3, check)];
  assert.equal(distillationOf({ turns }).gate.tier, 'verified');
  assert.equal(gateOf(turns).workTurns, 2);
  assert.equal(isEpisodeReady(turns), true);
});

test('only one bounded probe result with an attributable zero is admissible', () => {
  for (const patch of [
    { exit: 1 }, { exit: null }, { exit: '0' }, { failed: true },
    { command: check.command + ' | tail' }, { command: check.command + ' --evolver-probes=record' },
    ...['', '1 passed in 0.1s', 'Evolver probes passed 0', 'Evolver probes passed 13',
      'Evolver probes passed 1.5', 'echo Evolver probes passed 2',
      ...['Evolver probes passed 2', 'Evolver probes failed', '1 failed', '1 skipped', '2 xfailed',
        '1 xpassed', '1 error', 'ERROR collecting cases'].map(line => check.output + '\n' + line),
    ].map(output => ({ output })),
  ]) blocked([turn(1, ...fixed, { ...check, ...patch })]);
  for (const n of [1, 12]) {
    const probe = { ...check, command: 'pytest --evolver-probes=check tests', output: 'Evolver probes passed ' + n + '\r\n' };
    assert.equal(gateOf([turn(1, ...fixed, probe)]).tier, 'verified');
  }
});

test('probe detection follows pytest arguments, not substrings, quoted prose or comments', () => {
  for (const command of [
    'pytest -k "help --evolver-probes check tests"', 'pytest --evolver-probes-extra check tests',
    'pytest tests # --evolver-probes check', 'pytest -- --evolver-probes check',
    'npm test -- --evolver-probes check', 'pytest tests; echo --evolver-probes check',
  ]) {
    const turns = [turn(1, { ...green, command })];
    assert.equal(gateOf(turns, { needsAmount: false }).tier, 'verified', command);
  }
  for (const command of [
    'pytest "--evolver-probes=check" tests', "pytest --evolver-probes 'record' tests",
    'python3 -m pytest -q --evolver-probes=check tests', "sh -c 'pytest --evolver-probes check tests'",
  ]) blocked([turn(1, { ...check, command })]);
});
