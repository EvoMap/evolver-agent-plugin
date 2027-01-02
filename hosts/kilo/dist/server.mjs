// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isAbsolute } from 'node:path';

import { createPluginChannel, isHeadlessRun } from '../../../lib/channels/plugin/adapter.js';
import { createRecallPreview } from '../../../lib/channels/plugin/recall-preview.js';
import profile from '../profile.js';
import { observeEvidence, sameDirectory } from './evidence.mjs';

const WAIT_MS = 6_000;
const TURN_TTL_MS = 30 * 60_000;
const END_EVENTS = new Set(['session.idle', 'session.error', 'session.drain.interrupted', 'session.deleted']);

const isUserText = (part) => part?.type === 'text' && !part.synthetic && !part.ignored && typeof part.text === 'string';

function promptOf(parts) {
  if (!Array.isArray(parts) || parts.some((part) => part?.type === 'subtask' || part?.metadata?.kilo?.injected)) return '';
  const prompt = parts.filter(isUserText).map((part) => part.text).join('\n').trim();
  return prompt.startsWith('/') ? '' : prompt;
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
  async server({ client, directory, serverUrl }) {
    if (typeof directory !== 'string' || !isAbsolute(directory) || isHeadlessRun(process.env, directory)) return {};
    const recall = createRecallPreview('kilo', process.env);
    const turns = new Map();
    let channel;
    const payloadOf = (sessionID, turn) => ({ sessionID, turnID: turn.messageID, directory });

    async function finish(sessionID, turn, record = null) {
      if (turns.get(sessionID) !== turn) return;
      turns.delete(sessionID);
      clearTimeout(turn.expiry);
      turn.controller.abort();
      if (!turn.confirmed) return;
      await turn.strategy;
      await channel.handle('terminal', { ...payloadOf(sessionID, turn), ...record, reason: record ? 'answer' : 'aborted',
        delivered: turn.delivered });
    }

    function discard(sessionID) {
      const turn = turns.get(sessionID);
      if (turn) void finish(sessionID, turn);
    }

    const evidence = observeEvidence({ client, directory, serverUrl, turnOf: (id) => turns.get(id), finish,
      idle: (id, turn) => {
        if (turn.idle) return;
        turn.idle = true;
        // Kilo emits idle before its turn-close event, which must still be allowed to settle the turn.
        clearTimeout(turn.expiry);
        turn.expiry = setTimeout(() => { void finish(id, turn); }, WAIT_MS);
        turn.expiry.unref?.();
      },
      disconnected: () => {
        for (const [id, turn] of turns) if (turn.confirmed) discard(id);
      } });
    async function strategyFor(sessionID, turn) {
      return recallFor(client, async ({ prompt, cwd, signal }) => {
        if (!evidence.ready()) return recall({ prompt, cwd, signal });
        if (turns.get(sessionID) !== turn || signal.aborted) return '';
        channel ??= createPluginChannel({ profile, overrides: { confirmTurnCompletion: true } });
        turn.confirmed = true;
        const answer = await channel.handle('prompt', { ...payloadOf(sessionID, turn), prompt });
        return answer?.strategy ?? '';
      }, directory, sessionID, turn);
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

        turn.strategy ??= strategyFor(sessionID, turn);
        const strategy = await turn.strategy;
        if (!strategy || turns.get(sessionID) !== turn || messages[index] !== latest) return;

        // Kilo saves chat.message parts to history. Replace only the message in the outgoing request.
        const first = latest.parts.findIndex(isUserText);
        const parts = latest.parts.map((part, at) => at === first ? { ...part, text: part.text + '\n\n' + strategy } : part);
        messages[index] = { ...latest, parts };
        turn.delivered = true;
      },

      event({ event }) {
        const { info } = event.properties ?? {};
        if (event.type === 'message.updated') {
          const turn = turns.get(info?.sessionID);
          if (turn && info?.role === 'assistant' && info.parentID === turn.messageID) {
            turn.answerCompleted = info.finish === 'stop' && Number.isFinite(info.time?.completed);
          }
          return;
        }
        if (!END_EVENTS.has(event.type)) return;
        const sessionID = event.properties?.sessionID ?? info?.id;
        const turn = turns.get(sessionID);
        if (event.type !== 'session.idle' || (turn?.answerCompleted && !turn.confirmed)) discard(sessionID);
      },
      async dispose() {
        evidence.close();
        await Promise.all([...turns].map(([id, turn]) => finish(id, turn)));
        channel?.close();
        await channel?.idle();
      },
    };
  },
};
