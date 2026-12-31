// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { createPluginChannel, isHeadlessRun, runProcess } from '../../../lib/channels/plugin/adapter.js';
import profile from '../profile.js';

const NAME = 'evolver_verify';
const FILE = /^(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.test\.[cm]?js$/;
const BAD_FILE = 'Verification requires a configured test file in the current turn.';
const TIMEOUT_MS = 60_000;
const CHILD_ENV = new Set(['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR']);

function testFilesOf(value) {
  try {
    const paths = JSON.parse(value);
    if (Array.isArray(paths) && paths.length && paths.every((path) =>
      typeof path === 'string' && path.length <= 240 && FILE.test(path))) return [...new Set(paths)];
  } catch {}
  return [];
}

function fileIn(cwd, testFile) {
  try {
    const workspace = realpathSync(cwd);
    const expected = join(workspace, testFile);
    const actual = realpathSync(expected);
    return relative(expected, actual) === '' && statSync(actual).isFile() ? actual : null;
  } catch {
    return null;
  }
}

const turnPayload = ({ cwd, sessionId, messageId }) => ({ cwd, sessionId, turnId: messageId });

export function optInVerification(cmd, env, currentTurn, connect = createPluginChannel) {
  const files = testFilesOf(env.EVOLVER_COMMAND_CODE_TEST_FILES);
  if (!files.length || typeof cmd.addTool !== 'function' || isHeadlessRun(env)) return null;
  const testEnv = Object.fromEntries(Object.entries(env).filter(([key]) => CHILD_ENV.has(key.toUpperCase())));

  const channel = connect({
    profile,
    env: { ...env, EVOLVER_AUTO_DISTILL: 'off', EVOLVER_AUTO_PUBLISH: 'off' },
    overrides: { confirmTurnCompletion: true },
  });

  function liveTurn({ state }, ctx) {
    const turn = currentTurn();
    if (turn && ctx?.session === turn.session && ctx.signal === turn.signal
      && !turn.signal.aborted && ctx.cwd === turn.cwd && state.sessionId === turn.sessionId) return turn;
    return null;
  }

  cmd.addTool({
    schema: {
      name: NAME,
      description: 'Run one of the explicitly configured Node test files and return its exit code.',
      input_schema: {
        type: 'object', properties: { testFile: { type: 'string', enum: files } },
        required: ['testFile'], additionalProperties: false,
      },
    },
    readOnly: false,
    async run({ input, toolCallId, signal, permissionMode }) {
      const turn = currentTurn();
      const call = turn?.checks?.get(toolCallId);
      if (!call || signal !== turn.signal || signal.aborted || !permissionMode || permissionMode === 'plan'
        || call.testFile !== input?.testFile || call.started) return { ok: false, error: BAD_FILE };
      call.started = true;
      const file = fileIn(turn.cwd, call.testFile);
      if (!file) return { ok: false, error: BAD_FILE };
      const result = await runProcess(process.execPath, ['--test', file], {
        cwd: turn.cwd, env: testEnv, timeoutMs: TIMEOUT_MS,
        signal: AbortSignal.any([signal, turn.controller.signal]), headless: true,
      });
      if (currentTurn() !== turn || signal.aborted || result.error || !Number.isInteger(result.code)) {
        return { ok: false, error: 'The test did not produce a verified exit code.' };
      }
      call.exit = result.code;
      const verdict = result.code === 0 ? 'passed' : 'failed';
      return { ok: true, content: [{ type: 'text', text: `Test ${verdict} (exit code ${result.code}).` }] };
    },
  });

  cmd.hooks({
    beforeToolCall(event, ctx) {
      const turn = liveTurn(event, ctx);
      if (event.toolName !== NAME) {
        if (turn) turn.unverified = true;
        return;
      }
      const { input, toolCallId } = event;
      if (!turn || isHeadlessRun(env, turn.cwd)) return { block: true, additionalContext: BAD_FILE };
      turn.checks ??= new Map();
      if (typeof toolCallId !== 'string' || !toolCallId.trim() || turn.checks.has(toolCallId)
        || !files.includes(input?.testFile) || Object.keys(input).length !== 1) {
        turn.unverified = true;
        return { block: true, additionalContext: BAD_FILE };
      }
      turn.checks.set(toolCallId, { testFile: input.testFile });
    },
    afterToolCall(event, ctx) {
      if (event.toolName !== NAME) return;
      const turn = liveTurn(event, ctx);
      if (!turn) return;
      const call = turn.checks?.get(event.toolCallId);
      if (!call || call.confirmed || event.isError || call.testFile !== event.input?.testFile || !Number.isInteger(call.exit)) {
        turn.unverified = true;
        return;
      }
      call.confirmed = true;
    },
  });

  return {
    async recall(turn) {
      // A workdir marker can identify an Evolver child even when the host strips its environment.
      if (isHeadlessRun(env, turn.cwd)) return '';
      turn.opened = true;
      return (await channel.handle('prompt', { ...turnPayload(turn), prompt: turn.prompt })).strategy ?? '';
    },
    async finish(turn, state, result, ctx) {
      if (!turn.opened) return;
      await turn.recipe;
      const answer = result?.finalText?.trim() ?? '';
      const checks = [...turn.checks ?? []];
      const completed = ctx.signal.aborted === false && result?.stopReason === 'end_turn'
        && state.sessionId === turn.sessionId && !turn.steered && !turn.unverified && answer
        && (state.messages.at(-1)?.role === 'assistant') && checks.length && checks.every(([, call]) => call.confirmed);
      const notes = completed ? checks.map(([callId, { testFile, exit }]) => ({
        kind: 'shell', command: `node --test ${testFile}`, callId, exit,
      })) : null;
      await channel.handle('terminal', {
        ...turnPayload(turn), delivered: turn.delivered === true, notes,
        reason: completed ? 'answer' : ctx.signal.aborted || result?.stopReason === 'interrupted' ? 'aborted' : 'error',
        answer: completed ? answer : '',
      });
    },
  };
}
