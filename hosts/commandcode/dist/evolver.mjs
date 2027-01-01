// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isAbsolute } from 'node:path';

import { createRecallPreview } from '../../../lib/channels/plugin/recall-preview.js';
import { optInVerification } from './verification.mjs';

const latestPromptIndex = (messages) => messages.findLastIndex((message) =>
  message.role === 'user' && (!Array.isArray(message.content)
    || message.content.length === 0 || !message.content.every((part) => part.type === 'tool_result')));

function promptText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content) && content.every((part) => part.type === 'text' && typeof part.text === 'string')) {
    return content.map((part) => part.text).join('\n').trim();
  }
  return '';
}

export default function evolverCommandCode(cmd, { env = process.env, connect } = {}) {
  const recall = createRecallPreview('commandcode', env);
  let input, active;
  const verification = optInVerification(cmd, env, () => active, connect);

  function reset() {
    input = undefined;
    active?.controller.abort();
    active = undefined;
  }

  function resetSession() {
    reset();
    verification?.resetSession();
  }

  cmd.hooks({
    onSessionStart: resetSession,
    onSessionEnd: resetSession,

    transformInput({ text }) {
      reset();
      const session = cmd.session;
      const prompt = typeof text === 'string' ? text.trim() : '';
      if (session && prompt) input = { session, prompt };
    },

    onTurnStart({ state, turnNumber }, ctx) {
      const submitted = input;
      if (turnNumber !== 1 || !submitted || ctx?.session !== submitted.session) return state;
      input = undefined;
      const { cwd, signal } = ctx;
      const user = state.messages[latestPromptIndex(state.messages)];
      const { messageId, source, isAutomated, isMeta } = user?.meta ?? {};
      if (!signal || signal.aborted || typeof cwd !== 'string' || !isAbsolute(cwd)
        || !state.sessionId || !messageId || source !== 'user' || isAutomated || isMeta
        || promptText(user.content) !== submitted.prompt) return state;
      active = {
        ...submitted, signal, cwd, sessionId: state.sessionId, messageId, controller: new AbortController(),
      };
      return state;
    },

    async transformContext({ messages, state, signal }, ctx) {
      const turn = active;
      if (!turn || signal !== turn.signal || signal.aborted
        || ctx?.session !== turn.session || state.sessionId !== turn.sessionId) return messages;
      const index = latestPromptIndex(messages);
      const user = messages[index];
      if (user?.meta?.messageId !== turn.messageId || promptText(user.content) !== turn.prompt) {
        turn.steered = true;
        return messages;
      }

      // Keep the Recipe in this model request copy, including after tool calls in the same run.
      turn.recipe ??= verification ? verification.recall(turn)
        : recall({ prompt: turn.prompt, cwd: turn.cwd, signal: AbortSignal.any([signal, turn.controller.signal]) });
      const recipe = await turn.recipe;
      if (active !== turn || signal.aborted || !recipe) return messages;
      turn.delivered = true;
      const content = typeof user.content === 'string'
        ? [user.content, recipe].join('\n\n')
        : [...user.content, { type: 'text', text: recipe }];
      return messages.map((message, at) => at === index ? { ...message, content } : message);
    },

    onRunEnd({ state, result }, ctx) {
      const turn = active;
      if (!turn || ctx?.signal !== turn.signal) return;
      reset();
      if (!verification) return;
      turn.steered ||= state.messages[latestPromptIndex(state.messages)]?.meta?.messageId !== turn.messageId;
      verification.stageCompletion(turn, state, result, ctx);
    },
  });
}
