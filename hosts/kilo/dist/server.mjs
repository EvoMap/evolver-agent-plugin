// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isAbsolute, resolve } from 'node:path';

import { createRecallPreview } from '../../../lib/channels/plugin/recall-preview.js';

const WAIT_MS = 6_000;
const TURN_TTL_MS = 30 * 60_000;
const END_EVENTS = new Set(['session.idle', 'session.error', 'session.drain.interrupted', 'session.deleted']);

const isUserText = (part) => part?.type === 'text' && !part.synthetic && !part.ignored && typeof part.text === 'string';

function promptOf(parts) {
  if (!Array.isArray(parts) || parts.some((part) => part?.type === 'subtask' || part?.metadata?.kilo?.injected)) return '';
  const prompt = parts.filter(isUserText).map((part) => part.text).join('\n').trim();
  return prompt.startsWith('/') ? '' : prompt;
}

function sameDirectory(expected, actual) {
  if (typeof actual !== 'string' || !isAbsolute(actual)) return false;
  return process.platform === 'win32'
    ? resolve(expected).toLowerCase() === resolve(actual).toLowerCase()
    : resolve(expected) === resolve(actual);
}

async function recallFor(client, recall, directory, sessionID, turn) {
  const signal = AbortSignal.any([turn.controller.signal, AbortSignal.timeout(WAIT_MS)]);
  try {
    const { data: session } = await client.session.get({ path: { id: sessionID }, query: { directory }, signal });
    if (signal.aborted || session?.id !== sessionID || session.parentID || !sameDirectory(directory, session.directory)) return '';
    return await recall({ prompt: turn.prompt, cwd: directory, signal });
  } catch {
    return '';
  }
}

export default {
  id: 'evolver-kilo',
  async server({ client, directory }) {
    if (typeof directory !== 'string' || !isAbsolute(directory)) return {};
    const recall = createRecallPreview('kilo', process.env);
    const turns = new Map();

    function discard(sessionID) {
      const turn = turns.get(sessionID);
      if (!turn) return;
      turns.delete(sessionID);
      clearTimeout(turn.expiry);
      turn.controller.abort();
    }

    return {
      'chat.message'({ sessionID }, { message, parts }) {
        const prompt = promptOf(parts);
        const messageID = message?.id;
        const current = turns.get(sessionID);
        if (current && current.messageID === messageID && current.prompt === prompt) return;
        discard(sessionID);
        if (!sessionID || message?.role !== 'user' || message.sessionID !== sessionID || !messageID || !prompt) return;
        const expiry = setTimeout(() => discard(sessionID), TURN_TTL_MS);
        expiry.unref();
        turns.set(sessionID, { messageID, prompt, expiry, controller: new AbortController() });
      },

      async 'experimental.chat.messages.transform'(_, { messages }) {
        const index = messages.findLastIndex(({ info }) => info.role === 'user');
        const latest = messages[index];
        const sessionID = latest?.info.sessionID;
        const turn = turns.get(sessionID);
        if (!turn || turn.messageID !== latest.info.id || turn.prompt !== promptOf(latest.parts)) return;

        turn.strategy ??= recallFor(client, recall, directory, sessionID, turn);
        const strategy = await turn.strategy;
        if (!strategy || turns.get(sessionID) !== turn || messages[index] !== latest) return;

        // Kilo saves chat.message parts to history. Replace only the message in the outgoing request.
        const first = latest.parts.findIndex(isUserText);
        const parts = latest.parts.map((part, at) => at === first ? { ...part, text: part.text + '\n\n' + strategy } : part);
        messages[index] = { ...latest, parts };
      },

      event({ event }) {
        if (!END_EVENTS.has(event.type)) return;
        discard(event.properties?.sessionID ?? event.properties?.info?.id);
      },
    };
  },
};
