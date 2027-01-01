// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { commandCatalog, createPluginChannel, isHeadlessRun } from '../../../lib/channels/plugin/adapter.js';
import { MODEL_ERROR, modelErrorOf } from '../../../lib/distill/model-error.js';
import { withoutSecrets } from '../../../lib/redact.js';
import { CHECK_COMMAND_MAX_CHARS } from '../../../lib/turn/record.js';
import { isVerificationCommand, verificationExitOf } from '../../../lib/verification.js';
import profile from '../profile.js';
import { piModel } from './model.js';

const SHELLS = new Set(['bash', 'powershell']);
const MAX_CALLS = 256;
const RECIPE_TYPE = 'evomap-evolver-recipe';
const RETRYABLE_STATE = new Set(['ELOCKED', 'ESTATEIO', 'EIO', 'EACCES', 'EBUSY', 'EPERM']);
const COMMANDS = new Set(['evolver-distill', 'evolver-drafts', 'evolver-status']);
const id = (value) => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;

function locationOf(ctx) {
  const sessionId = ctx.sessionManager?.getSessionId?.();
  return id(sessionId) && typeof ctx.cwd === 'string' && isAbsolute(ctx.cwd) ? { sessionId, cwd: ctx.cwd } : null;
}

function sameLocation(a, b) {
  return a && b && a.sessionId === b.sessionId && a.cwd === b.cwd;
}

function usesRoute(reply, selection, ctx) {
  return reply?.provider === selection.providerId && reply.model === selection.modelId && reply.api === ctx.model?.api;
}

function shellStart(run, event, pi) {
  if (!SHELLS.has(event.toolName)) return;
  const command = event.args?.command;
  if (typeof command !== 'string' || command.length > CHECK_COMMAND_MAX_CHARS) {
    run.incomplete = true;
    return;
  }
  const check = isVerificationCommand(command);
  if (event.parentToolCallId) {
    if (check) run.incomplete = true;
    return;
  }
  if (!id(event.toolCallId) || run.calls.has(event.toolCallId) || run.calls.size >= MAX_CALLS) {
    run.incomplete = true;
    return;
  }
  const source = pi.getAllTools?.()?.find(({ name }) => name === event.toolName)?.sourceInfo;
  const builtin = source?.source === 'builtin' && source.path === 'builtin:' + event.toolName;
  run.calls.set(event.toolCallId, { tool: event.toolName, command, check, builtin });
}

function shellResult(run, event) {
  const command = event.input?.command;
  if (event.parentToolCallId) {
    if (SHELLS.has(event.toolName) && isVerificationCommand(command)) run.incomplete = true;
    return;
  }
  const call = run.calls.get(event.toolCallId);
  if (!call && !SHELLS.has(event.toolName)) return;
  if (!call || call.tool !== event.toolName || call.result || call.ended
    || typeof command !== 'string' || command.length > CHECK_COMMAND_MAX_CHARS) {
    run.incomplete = true;
    return;
  }
  call.check ||= isVerificationCommand(command);
  call.result = { command, exit: event.structuredContent?.exit_code, isError: event.isError };
}

function shellEnd(run, event) {
  if (event.parentToolCallId) return;
  const call = run.calls.get(event.toolCallId);
  if (!call && !SHELLS.has(event.toolName)) return;
  if (!call || call.tool !== event.toolName || call.ended) {
    run.incomplete = true;
    return;
  }
  call.ended = true;
  if (!call.check) return;
  const exit = event.result?.structuredContent?.exit_code;
  if (!call.builtin || !call.result || call.result.command !== call.command
    || !Number.isFinite(event.durationMs) || event.durationMs < 0
    || !Number.isSafeInteger(exit) || call.result.exit !== exit
    || event.isError !== (exit !== 0) || call.result.isError !== event.isError) return;
  if (verificationExitOf(call.command, exit) !== exit) return;
  const command = withoutSecrets(call.command);
  if (isVerificationCommand(command) && verificationExitOf(command, exit) === exit) call.receipt = { command, exit };
}

function notesOf(run) {
  return [...run.calls].flatMap(([callId, { receipt }]) => receipt ? [
    { kind: 'shell', callId, command: receipt.command, running: true },
    { kind: 'shell', callId, ...receipt },
  ] : []);
}

/** Bridge Pi's resident run callbacks to Evolver's native-confirmation path. */
export default function evolverPi(pi, { env = process.env, overrides = {} } = {}) {
  if (isHeadlessRun(env)) return;
  const model = piModel();
  const channel = createPluginChannel({ profile, env, overrides: { model, ...overrides, confirmTurnCompletion: true } });
  let session, frame, pending, flushing, closing = false;
  const active = (ctx) => !closing && sameLocation(frame, locationOf(ctx)) ? frame : null;
  const warn = (ctx) => ctx.ui?.notify?.('Evolver could not finish saving this Pi turn. Check the local state directory.', 'warning');
  const bind = async (ctx) => {
    try { return await model.captureContext(ctx); }
    catch (error) {
      const failure = modelErrorOf(error);
      return { unavailable: failure.kind === MODEL_ERROR.BLOCKED ? failure.reason : 'route_unresolved' };
    }
  };

  async function startSession(ctx) {
    const at = locationOf(ctx);
    if (!at || closing) return null;
    if (session) return sameLocation(session, at) ? session : null;
    let failed = false;
    session = at;
    const reply = await channel.handle('session_start', at, { onError: () => { failed = true; } });
    if (failed) {
      session = null;
      warn(ctx);
      return null;
    }
    if (reply.notice) ctx.ui?.notify?.(reply.notice, 'info');
    return closing ? null : at;
  }

  function save(ctx) {
    if (flushing) return flushing;
    if (!pending) return Promise.resolve(true);
    flushing = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        let failure;
        await channel.handle('terminal', pending, { onError: (error) => { failure = error; } });
        if (!failure) {
          pending = null;
          return true;
        }
        if (!RETRYABLE_STATE.has(failure.code)) break;
        if (attempt < 2) await delay(50);
      }
      warn(ctx);
      return false;
    })().finally(() => { flushing = null; });
    return flushing;
  }

  function finish(run, reason, ctx, answer = '') {
    const { sessionId, turnId, cwd } = run;
    frame = null;
    pending = { sessionId, turnId, cwd, reason, answer, notes: reason === 'answer' ? notesOf(run) : [],
      model: run.binding ?? { unavailable: 'route_unresolved' } };
    return save(ctx);
  }

  pi.on('session_start', async (_event, ctx) => { await startSession(ctx); });
  pi.on('before_agent_start', async (event, ctx) => {
    if (event.messageType !== 'user' || typeof event.prompt !== 'string') return;
    const at = await startSession(ctx);
    if (!at) return;
    const saved = frame ? await finish(frame, 'aborted', ctx) : await save(ctx);
    if (!saved || closing) return;
    const run = { ...at, turnId: randomUUID(), strategy: '', exposed: false, userMessages: 0, incomplete: false, calls: new Map() };
    frame = run;
    const reply = await channel.handle('prompt', { ...at, turnId: run.turnId, prompt: event.prompt },
      { onError: () => { run.incomplete = true; } });
    if (frame === run && !run.incomplete) run.strategy = reply.strategy ?? '';
  });
  pi.on('message_start', (event, ctx) => {
    const run = active(ctx);
    if (run && event.message?.role === 'user' && ++run.userMessages > 1) {
      run.incomplete = true;
      run.strategy = '';
    }
  });
  pi.on('context', async (event, ctx) => {
    const run = active(ctx);
    if (!run) return;
    const current = await bind(ctx);
    if (active(ctx) !== run) return;
    if (!run.binding) run.binding = current;
    else if (run.binding.configDigest !== current.configDigest && !run.binding.unavailable) {
      run.binding = { unavailable: 'route_changed' };
    }
    if (!run.strategy) return;
    run.exposed = true;
    const prior = event.messages.filter((message) => message.role !== 'custom' || message.customType !== RECIPE_TYPE);
    return { messages: [...prior, { role: 'custom', customType: RECIPE_TYPE, content: run.strategy, display: false, timestamp: Date.now() }] };
  });
  pi.on('agent_start', (_event, ctx) => {
    const run = active(ctx);
    if (run) run.response = null;
  });
  pi.on('agent_end', (event, ctx) => {
    const run = active(ctx);
    if (run) run.response = event.messages?.findLast((message) => message.role === 'assistant') ?? null;
  });
  pi.on('message_end', (event, ctx) => {
    const run = active(ctx);
    const selected = run?.binding?.selection;
    const reply = event.message;
    if (selected && reply?.role === 'assistant' && !usesRoute(reply, selected, ctx)) {
      run.binding = { unavailable: 'route_changed' };
    }
  });
  const invalidateRoute = (_event, ctx) => {
    const run = active(ctx);
    if (run?.binding) run.binding = { unavailable: 'route_changed' };
    model.clear();
  };
  pi.on('model_select', invalidateRoute);
  pi.on('thinking_level_select', invalidateRoute);
  pi.on('tool_execution_start', (event, ctx) => {
    const run = active(ctx);
    if (run) shellStart(run, event, pi);
  });
  pi.on('tool_result', (event, ctx) => {
    const run = active(ctx);
    if (run) shellResult(run, event);
  });
  pi.on('tool_execution_end', (event, ctx) => {
    const run = active(ctx);
    if (run) shellEnd(run, event);
  });
  pi.on('agent_settled', async (event, ctx) => {
    const run = active(ctx);
    if (!run) return;
    if (event.aborted === true) {
      await finish(run, 'aborted', ctx);
      return;
    }
    const content = run.response?.content;
    const answer = run.response?.stopReason === 'stop' && Array.isArray(content)
      ? withoutSecrets(content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')).trim().slice(0, 10_000)
      : '';
    const confirmed = event.aborted === false && ctx.isIdle?.() === true && !run.incomplete && Boolean(answer)
      && ctx.hasPendingMessages?.() === false
      && (!run.strategy || run.exposed) && [...run.calls.values()].every((call) => !call.check || call.receipt);
    const binding = run.binding;
    if (confirmed && binding?.selection) {
      const current = await bind(ctx);
      if (active(ctx) !== run) return;
      if (run.binding !== binding || current.configDigest !== binding.configDigest || !usesRoute(run.response, binding.selection, ctx)) {
        run.binding = { unavailable: 'route_changed' };
      }
    }
    await finish(run, confirmed ? 'answer' : 'error', ctx, confirmed ? answer : '');
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    if (closing) return;
    closing = true;
    channel.close();
    model.clear();
    const saved = frame ? await finish(frame, 'aborted', ctx) : await save(ctx);
    if (saved && session) await channel.handle('session_end', session, { onError: () => warn(ctx) });
    await channel.idle();
  });
  for (const command of commandCatalog.filter(({ name }) => COMMANDS.has(name))) pi.registerCommand?.(command.name, {
    description: command.description,
    handler: async (args, ctx) => {
      const at = await startSession(ctx);
      if (!at || frame || !(await save(ctx)) || closing) return;
      if (command.name === 'evolver-distill') await bind(ctx);
      if (closing) return;
      const reply = await channel.handle('command', { ...at, command: command.name, args: args.trim() }, { onError: () => warn(ctx) });
      if (reply.text) ctx.ui?.notify?.(reply.text, reply.ok ? 'info' : 'warning');
    },
  });
}
