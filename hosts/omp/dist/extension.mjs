// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

import { commandCatalog, createPluginChannel, isHeadlessRun } from '../../../lib/channels/plugin/adapter.js';
import { withoutSecrets } from '../../../lib/redact.js';
import { CHECK_COMMAND_MAX_CHARS } from '../../../lib/turn/record.js';
import { isVerificationCommand, verificationExitOf } from '../../../lib/verification.js';
import profile from '../profile.js';
import { createOmpModel } from './model.mjs';

const COMMANDS = new Set(['evolver-status', 'evolver-distill', 'evolver-drafts']);
const MAX_CALLS = 256;
const READ_ONLY = new Set(['read', 'grep', 'glob', 'find', 'ls']);
const sessionOf = (ctx) => ctx.sessionManager?.getSessionId?.();
const isMain = (ctx) => ctx.agent?.kind === 'main';
const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256;

function locationOf(ctx) {
  const sessionId = sessionOf(ctx);
  if (isMain(ctx) && id(sessionId) && typeof ctx.cwd === 'string' && isAbsolute(ctx.cwd)) return { sessionId, cwd: ctx.cwd };
  return null;
}

const sameLocation = (first, second) => first && second && first.sessionId === second.sessionId && first.cwd === second.cwd;

function userTextOf(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n').trim();
}

function stoppedAnswer(message) {
  return message?.role === 'assistant' && message.stopReason === 'stop' && Array.isArray(message.content)
    ? withoutSecrets(message.content.filter((part) => part?.type === 'text').map((part) => part.text).join('\n')).trim().slice(0, 10_000)
    : '';
}

function toolStart(run, event, omp) {
  const command = event.args?.command;
  const source = omp.getAllTools?.()?.find((tool) => tool.name === event.toolName)?.sourceInfo;
  const builtin = source?.source === 'builtin' && source.path === '<builtin:' + event.toolName + '>';
  if (!id(event.toolCallId) || run.seen.has(event.toolCallId) || run.seen.size >= MAX_CALLS) {
    run.incomplete = true;
    return;
  }
  run.seen.add(event.toolCallId);
  if (builtin && READ_ONLY.has(event.toolName)) return;
  if (event.toolName !== 'bash' || !isVerificationCommand(command)) {
    run.revision++;
    run.mutations.add(event.toolCallId);
    return;
  }
  if (event.parentToolCallId || !builtin || command.length > CHECK_COMMAND_MAX_CHARS) {
    run.incomplete = true;
    return;
  }
  run.calls.set(event.toolCallId, { command, builtin, revision: run.revision, overlapped: run.mutations.size > 0 });
}

function nativeExit(details, isError, workspace) {
  const exit = details?.trace?.status;
  if (!Number.isSafeInteger(exit) || (details.exitCode !== undefined && details.exitCode !== exit)
    || isError !== (exit !== 0) || details.async || details.backgroundJobs?.length || details.outputIncomplete) return null;
  // Oh My Pi stamps the actual directory when its Bash tool hoists an explicit cd.
  if (details.cwd !== undefined) {
    if (typeof details.cwd !== 'string' || !isAbsolute(details.cwd)) return null;
    try {
      const cwd = relative(realpathSync(workspace), realpathSync(details.cwd));
      if (cwd === '..' || cwd.startsWith('..' + sep) || isAbsolute(cwd)) return null;
    } catch { return null; }
  }
  return exit;
}

function checkResult(run, event) {
  if (event.toolName !== 'bash' || !isVerificationCommand(event.input?.command)) return;
  const call = run.calls.get(event.toolCallId);
  if (!call || event.parentToolCallId || !call.builtin || call.result !== undefined || call.finished || call.command !== event.input.command) {
    run.incomplete = true;
    return;
  }
  call.result = nativeExit(event.details, event.isError, run.cwd);
}

function finishCheck(run, event) {
  if (!run.seen.has(event.toolCallId)) { run.incomplete = true; return; }
  if (run.mutations.delete(event.toolCallId)) {
    run.revision++;
    return;
  }
  const call = run.calls.get(event.toolCallId);
  if (!call) return;
  if (event.toolName !== 'bash' || event.parentToolCallId || call.finished) {
    run.incomplete = true;
    return;
  }
  call.finished = true;
  const exit = nativeExit(event.result?.details, event.isError, run.cwd);
  if (call.overlapped || call.revision !== run.revision || !Number.isSafeInteger(exit) || call.result !== exit
    || verificationExitOf(call.command, exit) !== exit) return;
  const command = withoutSecrets(call.command);
  if (!isVerificationCommand(command) || verificationExitOf(command, exit) !== exit) return;
  call.receipt = { command, exit };
}

function carriesRecipe(payload, recipe) {
  if (!recipe || !payload || typeof payload !== 'object') return false;
  try { return JSON.stringify(payload).includes(JSON.stringify(recipe).slice(1, -1)); } catch { return false; }
}

export default function evolverOmp(omp, { env = process.env, overrides = {} } = {}) {
  if (isHeadlessRun(env)) return;
  const model = createOmpModel();
  const channel = createPluginChannel({ profile, env: { ...env, EVOLVER_AUTO_DISTILL: 'off', EVOLVER_AUTO_PUBLISH: 'off' },
    overrides: { model, ...overrides, confirmTurnCompletion: true } });
  let current, session, pending, closing = false;
  let io = Promise.resolve();
  const serial = (work) => {
    const result = io.then(work);
    io = result.catch(() => {});
    return result;
  };
  const active = (ctx) => !closing && sameLocation(current, locationOf(ctx)) ? current : null;
  const warn = (ctx) => ctx.ui?.notify?.('Evolver could not write Oh My Pi state.', 'warning');
  const send = async (event, payload, ctx, retrySettlement) => {
    let failed = false;
    const reply = await channel.handle(event, payload, { retrySettlement, onError: () => { failed = true; warn(ctx); } });
    return failed ? null : reply;
  };
  async function save(ctx) {
    if (pending && await send('terminal', pending.payload, ctx, pending.retrySettlement)) pending = null;
    return pending === undefined || pending === null;
  }
  async function end(run, ctx, reason, answer = '', checks = []) {
    if (!run?.opened || !(await save(ctx))) return;
    const { sessionId, cwd, turnId } = run;
    if (reason === 'answer' && run.stop.signal.aborted) { reason = 'aborted'; answer = ''; }
    const notes = reason === 'answer' ? checks.flatMap(([callId, { receipt }]) => [
      { kind: 'shell', callId, command: receipt.command, running: true },
      { kind: 'shell', callId, ...receipt },
    ]) : [];
    pending = { payload: { sessionId, cwd, turnId, reason, answer, notes, model: run.model,
      discardUndeliveredRecall: !run.delivered }, retrySettlement: {} };
    await save(ctx);
  }
  async function start(at, ctx) {
    if (!(await save(ctx))) return false;
    if (sameLocation(at, session)) return true;
    if (session && !(await send('session_end', session, ctx))) return false;
    session = null;
    const reply = await send('session_start', at, ctx);
    if (!reply) return false;
    session = at;
    if (reply.notice) ctx.ui?.notify?.(reply.notice, 'info');
    return true;
  }

  omp.on('before_agent_start', (event, ctx) => {
    const at = locationOf(ctx);
    if (!at || closing) return;
    model.stop();
    const old = current;
    const prompt = typeof event.prompt === 'string' ? event.prompt.trim() : '';
    current = event.reason === 'prompt' && prompt ? { ...at, prompt, turnId: randomUUID(), calls: new Map(), seen: new Set(),
      mutations: new Set(), revision: 0 } : null;
    return serial(() => end(old, ctx, 'aborted'));
  });

  omp.on('context', async ({ messages }, ctx) => {
    const run = active(ctx);
    if (!run || !Array.isArray(messages)) return;
    run.stop = null;
    const index = messages.findLastIndex((message) => message?.role === 'user');
    const user = messages[index];
    if (!user || userTextOf(user.content) !== run.prompt) { run.incomplete = true; return; }

    run.recall ??= serial(async () => {
      if (active(ctx) !== run || !(await start(run, ctx)) || active(ctx) !== run) return '';
      run.opened = true;
      const reply = await send('prompt', { sessionId: run.sessionId, cwd: run.cwd, turnId: run.turnId, prompt: run.prompt }, ctx);
      if (!reply) run.incomplete = true;
      return reply?.strategy ?? '';
    });
    const recipe = await run.recall;
    if (active(ctx) !== run || !recipe) return;
    run.recipe = recipe;
    // OMP applies this copy to the model request. The user message in the transcript is left untouched.
    const content = typeof user.content === 'string' ? [user.content, recipe].join('\n\n')
      : [...user.content, { type: 'text', text: recipe }];
    return { messages: messages.map((message, at) => at === index ? { ...message, content } : message) };
  });

  omp.on('tool_execution_start', (event, ctx) => { const run = active(ctx); if (run) toolStart(run, event, omp); });
  omp.on('tool_result', (event, ctx) => { const run = active(ctx); if (run) checkResult(run, event); });
  omp.on('tool_execution_end', (event, ctx) => { const run = active(ctx); if (run) finishCheck(run, event); });

  omp.on('before_provider_request', async (event, ctx) => {
    const run = active(ctx);
    if (!run) return;
    if (run.request) {
      run.routeUnproved = true;
      run.deliveryUnproved = true;
    }
    const request = { hasRecipe: carriesRecipe(event.payload, run.recipe) };
    run.request = request;
    if (event.payload?.model === ctx.model?.id) request.route = await model.snapshot(ctx);
  });
  omp.on('after_provider_response', (event, ctx) => {
    const run = active(ctx);
    if (!run) return;
    const request = run.request;
    run.request = null;
    const ok = event.status >= 200 && event.status < 300;
    if (ok && request?.hasRecipe && !run.deliveryUnproved) run.delivered = true;
    const route = request?.route;
    if (!ok || !route || route.auth.credentialId !== event.credentialId
      || (run.route && run.route.descriptor.configDigest !== route.descriptor.configDigest)) run.routeUnproved = true;
    else run.route = route;
  });
  omp.on('model_select', (_event, ctx) => {
    const run = active(ctx);
    if (run) run.routeUnproved = true;
    if (isMain(ctx)) model.clear();
  });

  omp.on('session_stop', (event, ctx) => {
    const run = active(ctx);
    if (!run) return;
    const message = event.last_assistant_message;
    const answer = stoppedAnswer(message);
    run.stop = event.session_id === run.sessionId && event.signal?.aborted === false
      && Number.isFinite(message?.timestamp) && answer ? { signal: event.signal, timestamp: message.timestamp, answer } : null;
  });
  omp.on('agent_end', (event, ctx) => {
    const run = active(ctx);
    if (!run || event.willContinue || event.awaitingAsyncWork) return;
    current = null;
    const last = event.messages?.findLast((message) => message?.role === 'assistant');
    const stop = run.stop;
    const checks = [...run.calls].filter(([, call]) => call.revision === run.revision);
    const verified = stop && stop.signal.aborted === false && last?.timestamp === stop.timestamp && stoppedAnswer(last) === stop.answer
      && ctx.isIdle?.() === true && ctx.hasPendingMessages?.() === false
      && !run.incomplete && run.mutations.size === 0 && checks.length > 0 && checks.every(([, call]) => call.receipt);
    return serial(async () => {
      const route = run.route;
      const selection = route?.descriptor.selection;
      if (verified && selection && !run.routeUnproved && !run.request && last.provider === selection.providerId
        && last.model === selection.modelId && last.api === 'openai-completions'
        && last.credentialId === route.auth.credentialId) run.model = model.bind(route);
      else if (verified) run.model = { unavailable: 'route_unresolved' };
      await end(run, ctx, verified ? 'answer' : 'aborted', verified ? stop.answer : '', checks);
    });
  });

  for (const event of ['session_start', 'session_switch', 'session_tree', 'session_shutdown']) {
    omp.on(event, (_event, ctx) => {
      if (!isMain(ctx)) return;
      const old = current;
      current = null;
      model.clear();
      if (event === 'session_shutdown') { closing = true; channel.close(); }
      return serial(async () => {
        await end(old, ctx, 'aborted');
        if (session && await save(ctx) && await send('session_end', session, ctx)) session = null;
        if (closing) await channel.idle();
      });
    });
  }

  for (const command of commandCatalog.filter(({ name }) => COMMANDS.has(name))) omp.registerCommand?.(command.name, {
    description: command.description,
    handler: (args, ctx) => {
      const at = locationOf(ctx);
      if (!at || current || closing || (command.name === 'evolver-drafts' && args.trim())) return;
      return serial(async () => {
        if (!(await start(at, ctx))) return;
        const reply = await send('command', { ...at, command: command.name, args: args.trim() }, ctx);
        if (reply?.text) ctx.ui?.notify?.(reply.text, reply.ok ? 'info' : 'warning');
      });
    },
  });
}
