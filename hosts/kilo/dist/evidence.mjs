// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isAbsolute, resolve } from 'node:path';

import { withoutSecrets } from '../../../lib/redact.js';
import { outputTailOf } from '../../../lib/turn/record.js';
import { isVerificationCommand, verificationExitOf } from '../../../lib/verification.js';

const MESSAGE_LIMIT = 64;
const RECONNECT_MS = 500;

export function sameDirectory(expected, actual) {
  if (typeof actual !== 'string' || !isAbsolute(actual)) return false;
  return process.platform === 'win32'
    ? resolve(expected).toLowerCase() === resolve(actual).toLowerCase()
    : resolve(expected) === resolve(actual);
}

/** Match the native assistant and persisted tool receipts to the user message that ran the turn. */
export function recordOf(messages, { sessionID, turnID, assistantID, directory }) {
  if (!Array.isArray(messages)) return null;
  const user = messages.findLastIndex(({ info }) => info?.role === 'user');
  const last = messages.at(-1);
  if (user < 0 || messages[user].info.id !== turnID || messages[user].info.sessionID !== sessionID
    || last?.info?.id !== assistantID || last.info.finish !== 'stop' || last.info.error
    || !Number.isFinite(last.info.time?.completed)) return null;

  const notes = [];
  let latestUnverifiedEnd = -Infinity;
  let lastCheckStart = -Infinity;
  for (const { info, parts } of messages.slice(user + 1)) {
    if (info?.role !== 'assistant' || info.sessionID !== sessionID || info.parentID !== turnID
      || info.error || !Number.isFinite(info.time?.completed) || !Array.isArray(parts)) return null;
    for (const part of parts) {
      if (part?.type !== 'tool') continue;
      const { start, end } = part.state?.time ?? {};
      if (part.messageID !== info.id || part.sessionID !== sessionID || !part.callID
        || part.state?.status !== 'completed' || !Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
      if (part.tool !== 'bash' || !isVerificationCommand(part.state.input?.command)) {
        latestUnverifiedEnd = Math.max(latestUnverifiedEnd, end);
        continue;
      }
      const command = withoutSecrets(part.state.input.command);
      const exit = part.state?.metadata?.exit;
      const workdir = part.state.input.workdir;
      if (workdir !== undefined && !sameDirectory(directory, workdir)) return null;
      if (!Number.isSafeInteger(exit) || !isVerificationCommand(command) || verificationExitOf(command, exit) !== exit) return null;
      lastCheckStart = Math.max(lastCheckStart, start);
      const base = { kind: 'shell', command, callId: part.callID };
      notes.push({ ...base, running: true }, { ...base, exit, output: outputTailOf(withoutSecrets(part.state.output)) });
    }
  }
  const answer = withoutSecrets(last.parts.filter((part) => part?.type === 'text' && !part.ignored && !part.synthetic)
    .map((part) => String(part.text ?? '')).join('\n')).trim();
  return notes.length && answer && latestUnverifiedEnd < lastCheckStart ? { notes, answer } : null;
}

/** Kilo exposes the terminal reason on the global event stream. Its ordinary plugin hook only sees idle. */
export function observeEvidence({ client, serverUrl, directory, turnOf, finish, idle, disconnected }) {
  if (serverUrl?.protocol !== 'http:' || serverUrl.hostname !== '127.0.0.1' || !serverUrl.port
    || typeof client.global?.event !== 'function' || typeof client.session?.messages !== 'function'
    || typeof client.tool?.ids !== 'function') {
    return { ready: () => false, close: () => {} };
  }
  const shutdown = new AbortController();
  let connected;
  let timer;
  async function listen() {
    const attempt = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, attempt.signal]);
    try {
      const { stream } = await client.global.event({ signal, onSseError: () => attempt.abort() });
      for await (const packet of stream) {
        if (signal.aborted) break;
        const event = packet?.payload;
        if (event?.type === 'server.connected') connected = signal;
        if (connected !== signal || packet?.directory !== directory) continue;
        const { sessionID, info, reason } = event?.properties ?? {};
        const turn = turnOf(sessionID ?? info?.sessionID);
        if (!turn) continue;
        if (event.type === 'session.turn.open') {
          turn.nativeStream = signal;
          turn.assistant = null;
        }
        if (event.type === 'message.updated' && info?.role === 'assistant' && info.parentID === turn.messageID) {
          turn.assistant = { signal, info };
        }
        if (event.type === 'session.idle' && turn.confirmed && turn.nativeStream === signal) idle(sessionID, turn);
        if (event.type !== 'session.turn.close' || !turn.confirmed || turn.assistant?.signal !== signal) continue;
        // A close after reconnect cannot prove completion for a turn opened on the previous stream.
        const assistant = turn.assistant.info;
        if (turn.nativeStream !== signal || reason !== 'completed' || assistant.finish !== 'stop' || assistant.error
          || !Number.isFinite(assistant.time?.completed)) {
          await finish(sessionID, turn);
          continue;
        }
        let record;
        try {
          const receiptSignal = AbortSignal.any([signal, turn.controller.signal, AbortSignal.timeout(3_000)]);
          const [{ data }, { data: ids }] = await Promise.all([
            client.session.messages({ path: { id: sessionID }, query: { directory, limit: MESSAGE_LIMIT }, signal: receiptSignal }),
            client.tool.ids({ query: { directory }, signal: receiptSignal }),
          ]);
          // Kilo lists duplicate IDs before its per-call registry would let a custom tool shadow built-in Bash.
          if (!receiptSignal.aborted && Array.isArray(ids) && ids.filter((id) => id === 'bash').length === 1) {
            record = recordOf(data, { sessionID, turnID: turn.messageID, assistantID: assistant.id, directory });
          }
        } catch { /* Without a native receipt the completed turn still cannot produce evidence. */ }
        await finish(sessionID, turn, record);
      }
    } catch { /* Keep recall available while the evidence stream reconnects. */ }
    finally {
      connected = null;
      attempt.abort();
      if (!shutdown.signal.aborted) disconnected();
      schedule(RECONNECT_MS);
    }
  }
  function schedule(delay) {
    if (shutdown.signal.aborted) return;
    timer = setTimeout(() => { void listen(); }, delay);
    timer.unref?.();
  }
  // The local HTTP listener starts after plugins are initialized.
  schedule(0);
  return {
    ready: () => Boolean(connected && !connected.aborted),
    close() { clearTimeout(timer); shutdown.abort(); },
  };
}
