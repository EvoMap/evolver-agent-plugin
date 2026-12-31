// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { staleSignalOf } from '../checks.js';
import { withoutSecrets } from '../redact.js';
import { DIAGNOSTIC_MAX_CHARS, DIAGNOSTICS_OMITTED, failedRunnerCommandOf, hasRunnerMarker, observedBehaviorOf, runnerAssertionOf } from '../runner-assertion.js';
import { isVerificationCommand, probeReceiptOf, pytestProbeModeOf, verificationExitOf, verificationFailureOf } from '../verification.js';

export const CHECK_COMMAND_MAX_CHARS = 2_000;
const OUTPUT_TAIL_MAX_LINES = 20;
export const OUTPUT_TAIL_MAX_BYTES = 2 * 1024;
export const TYPED_DIAGNOSTIC = /^(?:E[ \t]+)?([A-Za-z]\w*(?:Error|Exception):[ \t]*\S.*)$/u;
export { DIAGNOSTICS_OMITTED };

const bytesOf = (text) => new TextEncoder().encode(text).length;

/** The end of a check's output, where a failure is named or a pass counted: its last lines, within a couple of KiB. */
export function outputTailOf(text, maxLines = OUTPUT_TAIL_MAX_LINES, maxBytes = OUTPUT_TAIL_MAX_BYTES) {
  const lines = String(text ?? '').trimEnd().split('\n').slice(-maxLines);
  const tail = [];
  let bytes = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    bytes += bytesOf(lines[index]) + 1;
    if (bytes > maxBytes) break;
    tail.unshift(lines[index]);
  }
  if (tail.length === 0) return lines.at(-1).slice(-maxBytes / 4);
  return tail.join('\n');
}

// Keep whole typed diagnostics even if a runner appends a long report. Redact before separating lines.
function clippedOutputOf(output, check) {
  if (check && hasRunnerMarker(output) && (check.command?.length >= CHECK_COMMAND_MAX_CHARS || !failedRunnerCommandOf(check))) return DIAGNOSTICS_OMITTED;
  const assertion = runnerAssertionOf(output);
  if (assertion === null) return DIAGNOSTICS_OMITTED;
  const clean = (assertion?.normalized ?? withoutSecrets(String(output ?? ''))).trimEnd();
  const lines = clean.split('\n');
  const tail = outputTailOf(clean);
  const omitted = () => [
    DIAGNOSTICS_OMITTED,
    outputTailOf(lines.filter((line) => line.trim() !== DIAGNOSTICS_OMITTED).join('\n'),
      OUTPUT_TAIL_MAX_LINES - 1, OUTPUT_TAIL_MAX_BYTES - bytesOf(DIAGNOSTICS_OMITTED) - 1),
  ].join('\n');
  const diagnostics = new Map();
  let diagnosticBytes = 0;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (line.includes(DIAGNOSTICS_OMITTED)) return omitted();
    const diagnostic = TYPED_DIAGNOSTIC.exec(line)?.[1];
    if (!diagnostic) continue;
    if (line.length > DIAGNOSTIC_MAX_CHARS) return omitted();
    const key = diagnostic.replace(/\s+/gu, ' ');
    const bytes = bytesOf(raw) + 1;
    diagnosticBytes += bytes - (diagnostics.get(key)?.bytes ?? 0);
    diagnostics.set(key, { index, bytes });
  }
  if (diagnostics.size >= OUTPUT_TAIL_MAX_LINES || diagnosticBytes >= OUTPUT_TAIL_MAX_BYTES) return omitted();
  const kept = new Set(Array.from(diagnostics.values(), ({ index }) => index));
  const tailLines = tail.split('\n');
  const tailStart = lines.length - tailLines.length;
  if ([...kept].every((index) => index >= tailStart && lines[index] === tailLines[index - tailStart])) return tail;

  let bytes = diagnosticBytes;
  for (let index = lines.length - 1; index >= tailStart && kept.size < OUTPUT_TAIL_MAX_LINES; index -= 1) {
    if (kept.has(index) || !lines[index].trim()) continue;
    bytes += bytesOf(lines[index]) + 1;
    if (bytes > OUTPUT_TAIL_MAX_BYTES) break;
    kept.add(index);
  }
  return [...kept].sort((a, b) => a - b).map((index) => lines[index]).join('\n');
}

function checkFailed(note, exit = verificationExitOf(note.command, note.exit)) {
  return note.failed === true || verificationFailureOf({ exit, text: note.output });
}

/**
 * A check keeps its diagnostics and the end of its output, passed or failed: an error code the passing run printed too names no
 * failure.
 */
export function checkStepOf(check, output) {
  const { behavior, ...fields } = check;
  if (pytestProbeModeOf(check.command)) {
    return { kind: 'check', ...fields, output: probeReceiptOf(output) ?? DIAGNOSTICS_OMITTED };
  }
  const observation = observedBehaviorOf({ ...check, output });
  if (observation === null || (observation && check.command.length >= CHECK_COMMAND_MAX_CHARS)) {
    return { kind: 'check', ...fields, output: DIAGNOSTICS_OMITTED };
  }
  const tail = clippedOutputOf(observation?.output ?? output, check);
  return { kind: 'check', ...fields, ...(tail && { output: tail }), ...(observation && { behavior: observation.behavior }) };
}

export function checkOutputOf(output, check) {
  return check ? checkStepOf(check, output).output ?? '' : clippedOutputOf(output);
}

// A command that failed keeps the end of what it printed: the error is often the turn's turning point.
function commandStepOf(note) {
  const failed = note.kind === 'shell' && !note.running && (note.failed === true || (Number.isInteger(note.exit) && note.exit !== 0));
  const tail = failed && note.output ? commandOutputOf(note.output) : '';
  return { kind: 'command', command: note.command, ...(failed && { failed: true }), ...(tail && { output: tail }) };
}

// Even a failed shell command cannot supply runner evidence outside a verification step.
export const commandOutputOf = output => hasRunnerMarker(output) ? DIAGNOSTICS_OMITTED : outputTailOf(output);

/**
 * What a turn did, from the tool notes a host adapter wrote as each call finished:
 *   { kind: 'shell', command, exit?: number | null, failed?: true, output?: string, running?: true, callId?, label? }
 *   { kind: 'edit', paths, lines?, identifiers? }
 *   { kind: 'tool', command?, paths? }
 *   { kind: 'answer', text }        the turn's final answer, for a host that tells it before the turn's end
 * An exit code decides a check when it can be attributed to that check; a failing run piped through `tail`
 * can still exit zero. Without an attributable exit or a supported passing summary, `failed: null` keeps
 * the check's result unknown, and `failed: true` is a run the host saw fail without giving its code (a timeout, an
 * error step); no exit code is made up for either. A command still running has no verdict: a later note with its `callId`
 * settles it, and one still pending when the turn ends counts as not run. `label` names a check to the person, and
 * `lines` counts what an edit changed and `identifiers` the names it introduced, where the host says. `steps` keeps
 * the commands, checks and edits in the order they happened.
 */
export function turnRecordOf(notes, { pairShellCalls = false } = {}) {
  const record = { checks: [], commands: [], paths: [], edits: [], identifiers: [], changedLines: 0, answer: '', steps: [] };
  const pending = new Set();
  for (const note of pairShellCalls ? pairedNotes(notes ?? []) : notes ?? []) {
    if (note.kind === 'answer') {
      record.answer = String(note.text ?? '');
      continue;
    }
    const isCompletion = Boolean(note.callId) && pending.has(note.callId);
    if (isCompletion) pending.delete(note.callId);
    const isCheck = isCheckNote(note);
    if (typeof note.command === 'string' && note.command && !isCompletion) {
      record.commands.push(note.command);
      if (!isCheck) record.steps.push(commandStepOf(note));
    }
    record.paths.push(...(note.paths ?? []).filter((file) => typeof file === 'string' && file));
    if (note.kind === 'edit') noteEdit(record, note);
    if (!isCheck) continue;
    const probe = pytestProbeModeOf(note.command);
    if (note.running) {
      if (note.callId) pending.add(note.callId);
      // An unfinished check-mode probe remains an obligation until completion.
      if (probe && probe !== 'record') record.steps.push({ kind: 'check', command: note.command.slice(0, CHECK_COMMAND_MAX_CHARS), exit: null, failed: null });
      continue;
    }
    const exit = verificationExitOf(note.command, note.exit) ?? null;
    const failed = checkFailed(note, exit);
    const stale = failed === true ? staleSignalOf({ failed: true, output: note.output }) : null;
    const check = { command: note.command.slice(0, CHECK_COMMAND_MAX_CHARS), exit, failed, ...(note.label && { label: note.label }), ...(stale && { stale_signal: stale }) };
    // Supplementary probes belong to the ordered history, not the reuse verdict.
    if (!probe) record.checks.push(check);
    record.steps.push(checkStepOf({ ...check, behavior: note.behavior }, note.output));
  }
  return record;
}

function noteEdit(record, note) {
  const paths = (note.paths ?? []).filter((file) => typeof file === 'string' && file);
  record.edits.push(...paths);
  record.steps.push(...paths.map((path) => ({ kind: 'edit', path })));
  record.identifiers.push(...(note.identifiers ?? []).filter((name) => typeof name === 'string'));
  record.changedLines += Number(note.lines) || 0;
}

function pairedNotes(notes) {
  const calls = new Map();
  const result = [];
  for (const note of notes) {
    if (note.kind !== 'shell' || !note.callId) { result.push(note); continue; }
    let call = calls.get(note.callId);
    if (!call) {
      call = { command: note.command, position: result.length };
      calls.set(note.callId, call);
      result.push(null);
    }
    if (note.command !== call.command) {
      call.conflict = true;
      if (isVerificationCommand(note.command)) call.command = note.command;
    }
    if (note.running) call.started = true;
    else if (call.finished && note.exit !== call.finished.exit) call.conflict = true;
    else call.finished = note;
  }
  for (const { command, position, started, finished, conflict } of calls.values()) {
    result[position] = started && finished && !conflict ? finished : { kind: 'shell', command, exit: null };
  }
  return result;
}

const isCheckNote = note => note?.kind === 'shell' && isVerificationCommand(note.command);

// Inline assertions interrupt a failed-check streak but cannot certify a suite's success.
const NODE_EVAL = /(?:^|[;&\n])\s*node(?:\.exe)?\s+(?:--[\w-]+(?:=[\w.-]+)?\s+)*(?:-e\b|--eval\b|<<)/;
const NODE_STDIN = /(?:^|\n)['"]@\s*\|\s*node(?:\.exe)?(?:\s|$)/;
const ASSERT_MODULE = /(?:\bfrom\s*|\brequire\(\s*)['"](?:node:)?assert(?:\/strict)?['"]/;
export const isCheckAttempt = note => isCheckNote(note) || (note?.kind === 'shell'
  && (NODE_EVAL.test(note.command) || NODE_STDIN.test(note.command)) && ASSERT_MODULE.test(note.command));

/** Whether a tool note is a finished test, build, lint or type-check that failed. */
export function isFailedCheck(note) {
  return isCheckNote(note) && !note.running && checkFailed(note) === true;
}
