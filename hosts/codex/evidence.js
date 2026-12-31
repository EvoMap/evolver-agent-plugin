// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

import { hasRunnerMarker } from '../../lib/runner-assertion.js';
import { isVerificationCommand, verificationExitOf } from '../../lib/verification.js';

export const SHELL_TOOL = 'Bash';
export const PATCH_TOOL = 'apply_patch';

const FILE_HEADER = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/;
const EMBEDDED_PATCH = /^\*\*\* Begin Patch$[\s\S]*?^\*\*\* End Patch$/m;
const APPLIED = /^Exit code: 0\b|^Success\./m;
const OUTPUT_MARKER = /^Output:$/m;
const EXIT_HEADER = /^(?:Exit code: |Process exited with code )(-?\d+)$/m;
const STILL_RUNNING = /^Process running with session ID \d+$/m;
const TIMED_OUT = /^command timed out after \d+ milliseconds\n/;

const text = (value) => (typeof value === 'string' ? value : '');

/** The patch a call applies: apply_patch's own input, or one a Bash command feeds to `apply_patch <<'PATCH'`. */
function patchOf(toolName, command) {
  if (typeof command !== 'string') return null;
  if (toolName === PATCH_TOOL) return command;
  return EMBEDDED_PATCH.exec(command)?.[0] ?? null;
}

/** Every file a patch adds, updates, deletes or moves to, as the patch names it (relative to the session's cwd). */
export function patchedPaths(patch) {
  const paths = [];
  for (const line of String(patch ?? '').split('\n')) {
    const match = FILE_HEADER.exec(line.trimEnd());
    const file = (match?.[1] ?? match?.[2])?.trim();
    if (file && !paths.includes(file)) paths.push(file);
  }
  return paths;
}

const patchApplied = (response) => APPLIED.test(text(response));

function headerOf(output) {
  const marker = OUTPUT_MARKER.exec(output);
  return marker ? output.slice(0, marker.index) : '';
}

/**
 * A Bash result as PostToolUse hands it over. Codex gives the bare output, without the exit code the model sees, so
 * a check needs explicit passing or failing evidence in its output; ordinary stdout leaves it unknown. An
 * `Exit code:` or `Process exited with code` header, where one comes along, decides, and a timed-out run failed.
 * A run still going at its wait limit has no verdict until its completion.
 */
function shellNoteOf(command, output, callId) {
  const ids = callId ? { callId } : {};
  const header = headerOf(output);
  if (STILL_RUNNING.test(header)) return { kind: 'shell', command, running: true, ...ids };
  const exit = EXIT_HEADER.exec(header);
  if (exit) return { kind: 'shell', command, exit: Number(exit[1]), output: output.slice(OUTPUT_MARKER.exec(output).index), ...ids };
  return { kind: 'shell', command, exit: null, ...(TIMED_OUT.test(output) && { failed: true }), output, ...ids };
}

const ROLLOUT = /^(\d{4})\/(\d\d)\/(\d\d)\/rollout-\1-\2-\3T\d\d-\d\d-\d\d-([a-f\d-]{36})\.jsonl$/iu;

function trustedRollout(payload, context) {
  const { session_id: session, transcript_path: file } = payload;
  const env = context.env ?? {};
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || homedir(), '.codex');
  if (!path.isAbsolute(home) || !path.isAbsolute(text(file))) return false;
  const relative = path.relative(path.join(home, 'sessions'), file).split(path.sep).join('/');
  return ROLLOUT.exec(relative)?.[4] === session && context.transcriptIsCanonical?.() === true;
}

function sameCommand(argv, command) {
  if (!Array.isArray(argv) || argv.length !== 3 || !path.isAbsolute(text(argv[0])) || argv[2] !== command) return false;
  const shell = path.basename(argv[0]);
  if (/^(?:pwsh|powershell)(?:\.exe)?$/iu.test(shell)) return argv[1] === '-Command';
  return /^(?:bash|sh|zsh)$/u.test(shell) && (argv[1] === '-c' || argv[1] === '-lc');
}

// The Bash hook can have only stdout. Corroborate one completed execution from this rollout,
// never by matching a summary, a nearby command or a completion that arrived after the hook.
function completedExitOf(payload, context) {
  const { session_id: session, turn_id: turn, tool_use_id: id, cwd, tool_input: { command }, tool_response: output } = payload;
  if (context?.hostEvent !== 'PostToolUse' || (payload.hook_event_name && payload.hook_event_name !== context.hostEvent)
    || !Number.isSafeInteger(context.startedAt)
    || !text(session) || !text(turn) || !text(id) || !path.isAbsolute(text(cwd)) || !trustedRollout(payload, context)) return null;
  const size = context.transcriptSize();
  const data = context.transcriptSince(0);
  // readSince is bounded. A clipped or changing file cannot rule out another completion for this ID.
  if (!size || Buffer.byteLength(data) !== size || !data.endsWith('\n') || context.transcriptSize() !== size) return null;
  let matched = false;
  let exit = null;
  for (const [index, line] of data.trimEnd().split('\n').entries()) {
    let row;
    try { row = JSON.parse(line); } catch { return null; }
    const event = row?.payload;
    if (!index && (row?.type !== 'session_meta' || event?.id !== session)) return null;
    if (row?.type !== 'event_msg' || event?.type !== 'item_completed' || event.item?.id !== id) continue;
    const timestamp = Date.parse(text(row.timestamp));
    if (!Number.isFinite(timestamp)) return null;
    if (timestamp > context.startedAt) continue;
    const item = event.item;
    if (matched || event.thread_id !== session || event.turn_id !== turn || item.type !== 'CommandExecution'
      || !Number.isSafeInteger(event.completed_at_ms) || event.completed_at_ms > timestamp
      || !sameCommand(item.command, command) || item.cwd !== pathToFileURL(cwd).href
      || item.aggregated_output !== output || !Number.isSafeInteger(item.exit_code)
      || item.status !== (item.exit_code === 0 ? 'completed' : 'failed')) return null;
    matched = true;
    exit = verificationExitOf(command, item.exit_code);
  }
  return exit;
}

// A command that both applies a patch and runs a check is kept as the check: its verdict outweighs the edit.
function bashNoteOf(payload, context) {
  const { tool_input: input, tool_response: response, tool_use_id: callId } = payload;
  const command = text(input?.command);
  if (!command) return null;
  const patch = patchOf(SHELL_TOOL, command);
  const paths = patchedPaths(patch);
  if (patch && !isVerificationCommand(command)) return { kind: patchApplied(response) ? 'edit' : 'tool', command, paths };
  const structured = hasRunnerMarker(response);
  const note = structured ? { kind: 'shell', command, exit: null, output: text(response), ...(text(callId) && { callId }) }
    : shellNoteOf(command, text(response), text(callId));
  if (note.exit === null && !note.failed && isVerificationCommand(command)) {
    const exit = completedExitOf(payload, context);
    if (structured || exit === 0) note.exit = exit;
  }
  return { ...note, ...(paths.length > 0 && { paths }) };
}

function patchNoteOf({ tool_input: input, tool_response: response }) {
  const paths = patchedPaths(patchOf(PATCH_TOOL, input?.command));
  return { kind: patchApplied(response) ? 'edit' : 'tool', paths };
}

const NOTES = { [SHELL_TOOL]: bashNoteOf, [PATCH_TOOL]: patchNoteOf };

/** What one Bash or apply_patch call did, from its PostToolUse payload; null for any other tool. */
export const toolNoteOf = (payload, context) => NOTES[payload.tool_name]?.(payload, context) ?? null;

const absoluteIn = (cwd, file) => {
  if (path.isAbsolute(file)) return file;
  return path.isAbsolute(text(cwd)) ? path.join(cwd, file) : null;
};

/** The files a patch is about to change, absolute, from a PreToolUse of apply_patch or of a Bash that runs one. */
export const editedFilesOf = ({ tool_name: name, tool_input: input, cwd }) =>
  patchedPaths(patchOf(name, input?.command)).map((file) => absoluteIn(cwd, file)).filter(Boolean);
