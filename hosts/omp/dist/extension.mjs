// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isAbsolute } from 'node:path';

import { createRecallPreview } from '../../../lib/channels/plugin/recall-preview.js';

const sessionOf = (ctx) => ctx.sessionManager?.getSessionId?.();
const isMain = (ctx) => ctx.agent?.kind === 'main';

function userTextOf(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text).join('\n').trim();
}

export default function evolverOmp(omp, { env = process.env } = {}) {
  const recall = createRecallPreview('omp', env);
  let active;

  function clear() {
    active?.controller.abort();
    active = undefined;
  }

  omp.on('before_agent_start', (event, ctx) => {
    if (!isMain(ctx)) return;
    clear();
    const sessionId = sessionOf(ctx);
    const prompt = typeof event.prompt === 'string' ? event.prompt.trim() : '';
    if (event.reason !== 'prompt' || !prompt || !sessionId || typeof ctx.cwd !== 'string' || !isAbsolute(ctx.cwd)) return;
    active = { prompt, sessionId, cwd: ctx.cwd, controller: new AbortController() };
  });

  omp.on('context', async ({ messages }, ctx) => {
    const turn = active;
    if (!turn || !isMain(ctx) || turn.sessionId !== sessionOf(ctx) || turn.cwd !== ctx.cwd || !Array.isArray(messages)) return;
    const index = messages.findLastIndex((message) => message?.role === 'user');
    const user = messages[index];
    if (!user || userTextOf(user.content) !== turn.prompt) return;

    // OMP applies this copy to the model request. The user message in the transcript is left untouched.
    turn.recipe ??= recall({ prompt: turn.prompt, cwd: turn.cwd, signal: turn.controller.signal });
    const recipe = await turn.recipe;
    if (active !== turn || !recipe) return;
    const content = typeof user.content === 'string'
      ? [user.content, recipe].join('\n\n')
      : [...user.content, { type: 'text', text: recipe }];
    return { messages: messages.map((message, at) => at === index ? { ...message, content } : message) };
  });

  for (const event of ['session_start', 'agent_end', 'session_shutdown']) {
    omp.on(event, (_event, ctx) => { if (isMain(ctx)) clear(); });
  }
}
