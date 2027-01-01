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
  if (!files.length || typeof cmd.addTool !== 'function' || typeof cmd.on !== 'function' || isHeadlessRun(env)) return null;
  const testEnv = Object.fromEntries(Object.entries(env).filter(([key]) => CHILD_ENV.has(key.toUpperCase())));

  const channel = connect({
    profile,
    env: { ...env, EVOLVER_AUTO_DISTILL: 'off', EVOLVER_AUTO_PUBLISH: 'off' },
    overrides: { confirmTurnCompletion: true },
  });
  let waiting, settlement, bound;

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
    async run({ input, signal, permissionMode }) {
      const turn = currentTurn();
      const call = turn?.check;
      if (!call || signal !== turn.signal || signal.aborted || permissionMode === 'plan'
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
      call.output = `Test ${verdict} (exit code ${result.code}).`;
      return { ok: true, content: [{ type: 'text', text: call.output }] };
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
      if (turn.check) {
        turn.unverified = true;
        return { block: true, additionalContext: 'Only one verification is supported per turn.' };
      }
      if (typeof toolCallId !== 'string' || !toolCallId.trim()
        || !files.includes(input?.testFile) || Object.keys(input).length !== 1) {
        turn.unverified = true;
        return { block: true, additionalContext: BAD_FILE };
      }
      turn.check = { toolCallId, testFile: input.testFile };
    },
    afterToolCall(event, ctx) {
      if (event.toolName !== NAME) return;
      const turn = liveTurn(event, ctx);
      if (!turn) return;
      const call = turn.check;
      if (!call || call.toolCallId !== event.toolCallId || call.confirmed || event.isError
        || call.testFile !== event.input?.testFile || !Number.isInteger(call.exit)
        || event.result?.length !== 1 || event.result[0]?.type !== 'text' || event.result[0].text !== call.output) {
        turn.unverified = true;
        return;
      }
      call.confirmed = true;
    },
  });

  cmd.on('run_end', ({ result }) => {
    if (!waiting || waiting.result !== result) return;
    const { turn, state, signal } = waiting;
    waiting = undefined;
    const answer = result.finalText?.trim() ?? '';
    const call = turn.check;
    const aborted = signal.aborted || result.stopReason === 'interrupted';
    const completed = !aborted && result.stopReason === 'end_turn' && state.sessionId === turn.sessionId
      && !turn.steered && !turn.unverified && answer && state.messages.at(-1)?.role === 'assistant' && call?.confirmed;
    const notes = completed ? [{
      kind: 'shell', command: `node --test ${call.testFile}`, callId: call.toolCallId, exit: call.exit,
    }] : null;
    settlement = turn.recipe.then(() => channel.handle('terminal', {
      ...turnPayload(turn), delivered: turn.delivered === true, notes,
      reason: completed ? 'answer' : aborted ? 'aborted' : 'error',
      answer: completed ? answer : '',
    }));
    return settlement;
  });

  cmd.addCommand?.({
    name: 'evolver-distill',
    description: 'Prepare a private draft prompt from this session’s verified work.',
    async handler({ args, cwd }) {
      const current = bound;
      await settlement;
      if (!current || bound !== current || cmd.session !== current.session || cwd !== current.at.cwd
        || currentTurn() || waiting || isHeadlessRun(env, cwd)) return { message: 'Finish a verified turn in this Command Code session first.' };
      const result = await channel.handle('command', { ...current.at, command: 'evolver-distill', args: typeof args === 'string' ? args : '' });
      if (bound !== current || cmd.session !== current.session || currentTurn() || waiting) {
        return { message: 'The Command Code session changed. Request the draft prompt again.' };
      }
      const text = profile.commands.scriptAnswer(result);
      return { message: result.agentGene ? `Command Code session ID: ${current.at.sessionId}\n\n${text}` : text };
    },
  });

  return {
    resetSession() {
      bound = undefined;
      waiting = undefined;
    },
    async recall(turn) {
      // A workdir marker can identify an Evolver child even when the host strips its environment.
      await settlement;
      if (currentTurn() !== turn || turn.signal.aborted || isHeadlessRun(env, turn.cwd)) return '';
      bound = { session: turn.session, at: turnPayload(turn) };
      turn.opened = true;
      return (await channel.handle('prompt', { ...turnPayload(turn), prompt: turn.prompt })).strategy ?? '';
    },
    stageCompletion(turn, state, result, ctx) {
      if (!turn.opened) return;
      // Other onRunEnd hooks are still running. Esc can abort this turn until the host emits run_end.
      waiting = { turn, state, result, signal: ctx.signal };
    },
  };
}
