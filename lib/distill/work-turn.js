// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { withoutSecrets } from '../redact.js';
import { checkStepOf, commandOutputOf } from '../turn/record.js';
import { pytestProbeModeOf } from '../verification.js';

// A work turn is what a session accumulates for distillation: a turn that edited files, ran a check, or ran a few
// commands. Reading, searching and answering questions are not work, and neither interrupts the accumulation.
// Keys and tokens are stripped here, before anything is written down or reaches a model or the Proxy.

const MIN_COMMANDS = 3;
const PROMPT_MAX_CHARS = 2_000;
const ANSWER_MAX_CHARS = 2_000;
const CORRECTION_MAX_CHARS = 600;
const COMMAND_MAX_CHARS = 1_000;
const MAX_STEPS = 60;

export const isWorkTurn = (record) => record.edits.length > 0 || record.checks.length > 0
  || record.commands.length >= MIN_COMMANDS || record.commands.some(pytestProbeModeOf);

// An agent's report or a host's older record keeps no order between its checks and edits; the edits go before the
// last check, the run that verified them.
function derivedStepsOf(record) {
  const checkCommands = new Set(record.checks.map((check) => check.command));
  const commands = record.commands.filter((command) => !checkCommands.has(command)).map((command) => ({ kind: 'command', command }));
  const checks = record.checks.map((check) => ({ kind: 'check', ...check }));
  const edits = [...new Set(record.edits)].map((path) => ({ kind: 'edit', path }));
  return [...commands, ...checks.slice(0, -1), ...edits, ...checks.slice(-1)];
}

const clipped = (text, max) => withoutSecrets(String(text ?? '')).slice(0, max);

/** Whether a check's command reaches the length a work turn keeps, so the command kept is cut, or may be. */
export const isCutCommand = (command) => withoutSecrets(String(command ?? '')).length >= COMMAND_MAX_CHARS;

// A check cut to the limit keeps no verdict, whether cut now or in a range kept under older rules: a cut command is no
// command anyone can rerun or read safely (a heredoc loses its quote), so it is neither evidence nor a trace row.
function redactedStep(step) {
  if (step.kind === 'edit') return { kind: 'edit', path: withoutSecrets(step.path) };
  if (step.kind === 'command') {
    const failed = step.failed === true ? { failed: true, ...(step.output && { output: commandOutputOf(withoutSecrets(step.output)) }) } : {};
    return { kind: 'command', command: clipped(step.command, COMMAND_MAX_CHARS), ...failed };
  }
  const { command, exit, failed, output } = step;
  const whole = !isCutCommand(command);
  return checkStepOf({
    command: clipped(command, COMMAND_MAX_CHARS),
    exit: whole && Number.isInteger(exit) ? exit : null,
    failed: whole && typeof failed === 'boolean' ? failed : null,
    ...(step.behavior !== undefined && { behavior: step.behavior }),
  }, output);
}

/** The ordered steps of a turn record: its own order where the host kept one, else derived. */
export const stepsOf = (record) => (Array.isArray(record.steps) ? record.steps : derivedStepsOf(record));

/** One work turn as the session's range keeps it, redacted; `head` is `{ root, head }` when the turn began. */
export function workTurnOf({ turn, prompt, record, answer, head = null, now }) {
  const steps = stepsOf(record);
  // A clipped probe could hide a failure or merge two distinct invocations.
  const probesOmitted = steps.slice(0, -MAX_STEPS).some(step => pytestProbeModeOf(step.command))
    || record.commands?.some(command => pytestProbeModeOf(command) && clipped(command, COMMAND_MAX_CHARS) !== command);
  return {
    turn,
    prompt: clipped(prompt, PROMPT_MAX_CHARS),
    steps: steps.slice(-MAX_STEPS).map(redactedStep),
    ...(probesOmitted && { probesOmitted }),
    answer: clipped(answer, ANSWER_MAX_CHARS),
    ...(head && { head }),
    at: now,
  };
}

export const correctionTextOf = (text) => clipped(text, CORRECTION_MAX_CHARS);

/** A work turn kept earlier, redacted again under the current rules. */
export const redactedAgain = (turn) => ({
  ...turn,
  prompt: clipped(turn.prompt, PROMPT_MAX_CHARS),
  steps: (turn.steps ?? []).map(redactedStep),
  answer: clipped(turn.answer, ANSWER_MAX_CHARS),
  ...(turn.correction && { correction: correctionTextOf(turn.correction) }),
});
