// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { setTimeout as delay } from 'node:timers/promises';

import { recallRequestOf } from '../../app/recall-request.js';
import { promptTextOf, recallStrategy, taskTextOf } from '../../recall.js';
import { clientOf } from '../../runtime/client.js';
import { isHeadlessRun } from '../../runtime/headless.js';
import { proxyFetchOf } from '../../runtime/proxy.js';
import { settingsOf } from '../../runtime/settings.js';

const WAIT_MS = 6_000;
const RECIPE_MARGIN_MS = 300;

/** A resident extension can preview context without opening a session, recording reuse or scheduling work. */
export function createRecallPreview(agent, env) {
  const client = clientOf({ agent });
  const proxy = { request: proxyFetchOf(env, { clientHeaders: client.headers }) };

  return async ({ prompt, cwd, signal }) => {
    if (signal.aborted || isHeadlessRun(env, cwd) || !settingsOf(env).recall) return '';
    const text = promptTextOf(prompt);
    const task = taskTextOf(text);
    const attempt = recallRequestOf(proxy, { timeoutMs: WAIT_MS });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(WAIT_MS)]);
    deadline.addEventListener('abort', attempt.cancel, { once: true });
    const recipeCutoff = delay(WAIT_MS - RECIPE_MARGIN_MS, null, { ref: false, signal: attempt.signal }).catch(() => null);
    try {
      const result = await recallStrategy(attempt.request, text, {
        context: task ? { task, trigger: 'turn_start' } : null,
        projectDir: cwd,
        closingOf: () => 'Apply it where it fits.',
        recipeCutoff,
      });
      return deadline.aborted ? '' : result.text ?? '';
    } catch {
      return '';
    } finally {
      deadline.removeEventListener('abort', attempt.cancel);
      attempt.cancel();
    }
  };
}
