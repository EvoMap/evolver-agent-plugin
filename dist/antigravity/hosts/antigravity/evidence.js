// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { turnRecordOf } from '../../lib/turn/record.js';
import { stepsAfter, turnActivityOf } from './transcript.js';

// Hooks get no tool output and no exit code: Antigravity writes the exit code into the command's result step
// (`The command exited with code 2.`), so every call of a turn is read back from the transcript as a tool note.

export const SHELL_TOOL = 'run_command';
// Antigravity renamed its file tools: agy 2.x writes with `write_file` and `edit_file` (the path under `Path`), earlier
// versions with `write_to_file`, `replace_file_content` and `multi_replace_file_content` (under `TargetFile`). Both
// generations are edits, or a session on either would never record one.
export const EDIT_TOOLS = Object.freeze(['write_to_file', 'replace_file_content', 'multi_replace_file_content', 'write_file', 'edit_file']);
// An MCP call (a browser, a database, a cloud console) is the work of an analysis session. It is a command for the
// work-turn count, named by server and tool only: its arguments can hold queries, credentials or a person's data.
export const MCP_TOOL = 'call_mcp_tool';

const EDIT_PATH_KEYS = ['TargetFile', 'Path'];
const PATH_KEYS = ['TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'Path'];
const COMPLETED = new Set(['DONE', 'ERROR']);
const EXIT_LINE = /^The command exited with code (-?\d+)\./m;
const EXIT_IN_ERROR = /\bexit (?:status|code)\D*(-?\d+)/i;
const OUTPUT_MARKER = /^Output:\n?/m;

const isFailed = (result) => !result || result.status === 'ERROR' || Boolean(result.error);

/** The file an edit is about to change, or null for any other tool call. */
export function editedFileOf(toolCall) {
  if (!EDIT_TOOLS.includes(toolCall?.name)) return null;
  const file = EDIT_PATH_KEYS.map((key) => toolCall.args?.[key]).find((value) => typeof value === 'string' && value);
  return file ?? null;
}

const MCP_NAME_PART = /^[\w.-]{1,64}$/;

/**
 * `mcp:<server>/<tool>` for an MCP call: the names when they are plain names, else `mcp:other`, so every MCP call is one
 * command of the same shape whatever it is named.
 */
export function mcpCommandOf(args) {
  const server = args?.ServerName;
  const tool = args?.ToolName;
  return MCP_NAME_PART.test(server ?? '') && MCP_NAME_PART.test(tool ?? '') ? `mcp:${server}/${tool}` : 'mcp:other';
}

function exitCodeOf(result) {
  const match = EXIT_LINE.exec(String(result.content ?? '')) ?? EXIT_IN_ERROR.exec(String(result.error ?? ''));
  return match ? Number(match[1]) : null;
}

function outputOf(content) {
  const text = String(content ?? '');
  const marker = OUTPUT_MARKER.exec(text);
  return marker ? text.slice(marker.index + marker[0].length) : text;
}

// A command with no result step, or one whose step has not completed (moved to the background), has no verdict.
function shellNote(command, result) {
  if (!result || !COMPLETED.has(result.status)) return { kind: 'shell', command, running: true };
  const exit = exitCodeOf(result);
  return { kind: 'shell', command, exit, ...(exit === null && isFailed(result) && { failed: true }), output: outputOf(result.content) };
}

function noteOf({ name, args, result }) {
  // An MCP call is its names only: its arguments (a query, a path, a person's data) are never read.
  if (name === MCP_TOOL) return { kind: 'tool', command: mcpCommandOf(args), paths: [] };
  const paths = PATH_KEYS.map((key) => args[key]).filter((value) => typeof value === 'string' && value);
  if (name === SHELL_TOOL && typeof args.CommandLine === 'string') return { ...shellNote(args.CommandLine, result), paths };
  return { kind: EDIT_TOOLS.includes(name) && !isFailed(result) ? 'edit' : 'tool', paths };
}

/** What the turn the marked prompt opened did, from the transcript's steps up to the next prompt. */
export function transcriptRecordOf(steps, mark) {
  const { calls, answer } = turnActivityOf(stepsAfter(steps, mark));
  return { ...turnRecordOf(calls.map(noteOf)), answer };
}
