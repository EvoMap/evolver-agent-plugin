// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { MODEL_ERROR, modelErrorOf } from '../distill/model-error.js';
import { distillModelsOf } from '../distill/model-settings.js';

export const DISTILL_TIMEOUT_MS = 120_000;
// A wait the provider names is taken in place while it is this short; a longer one, or none, is the range's backoff.
export const RATE_LIMIT_WAIT_MAX_MS = 60_000;
const RATE_LIMIT_WAITS = 2;

/** A distillation model call that failed, with its typed failure (see lib/distill/model-error.js). */
export class DistillModelError extends Error {
  constructor(failure, cause) {
    super(String(cause?.message ?? cause ?? failure.kind));
    this.failure = failure;
  }
}

/**
 * The models a distillation of `claimed` asks, in order: those Evolver's settings name for this agent, then the route
 * the session ran on; `{ error }` when the settings name them wrongly, or name any for a runtime that runs only the
 * route a session captured.
 */
export function distillModelsFor(ports, claimed) {
  const configured = ports.distillModels?.() ?? null;
  if (configured?.models && ports.model?.capture) return { error: 'this agent runs only the model route its session captured; remove its distill.models entry' };
  return distillModelsOf(configured, claimed.range.model);
}

// Each model call gets DISTILL_TIMEOUT_MS of its own: a distillation makes one to write the points, perhaps one to
// rewrite them, and up to six to screen each.
const callSignalOf = (signal) => AbortSignal.any([AbortSignal.timeout(DISTILL_TIMEOUT_MS), ...(signal ? [signal] : [])]);

const isShortWait = ({ kind, retryAfterMs }) => kind === MODEL_ERROR.RATE_LIMITED && retryAfterMs !== null && retryAfterMs <= RATE_LIMIT_WAIT_MAX_MS;

/**
 * Asks `models` in order and stays with the first that answers, so the screen hears the model that wrote the points.
 * A rate-limited model is asked again after the wait it names while that is short; a blocked one gives way to the
 * next until one answered. `complete(prompt)` → `{ answer, usage }`, or throws DistillModelError with the failure
 * that ended it; once every model is blocked, `blocked` with all their reasons.
 */
export function modelChainOf({ model, clock }, models, signal) {
  let at = 0;
  let answered = false;
  const reasons = [];
  async function waitedAnswer(prompt) {
    for (let waits = 0; ; waits += 1) {
      try {
        return await model.complete(models[at], prompt, callSignalOf(signal));
      } catch (error) {
        if (signal?.aborted) throw error;
        const failure = modelErrorOf(error);
        if (!isShortWait(failure) || waits >= RATE_LIMIT_WAITS) throw new DistillModelError(failure, error);
        await clock.sleep(failure.retryAfterMs, signal);
        signal?.throwIfAborted();
      }
    }
  }
  return {
    async complete(prompt) {
      for (;;) {
        try {
          const reply = await waitedAnswer(prompt);
          signal?.throwIfAborted();
          answered = true;
          return reply;
        } catch (error) {
          if (answered || error.failure?.kind !== MODEL_ERROR.BLOCKED) throw error;
          reasons.push(error.failure.reason);
          if (at === models.length - 1) throw new DistillModelError({ kind: MODEL_ERROR.BLOCKED, reason: [...new Set(reasons)].join(', ') }, error);
          at += 1;
        }
      }
    },
  };
}

const isUsage = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** What two model calls cost together: their counts added, field by field, whatever shape their host reports. */
export function usageSumOf(first, second) {
  if (!isUsage(first) || !isUsage(second)) return isUsage(first) ? first : second ?? null;
  const keys = [...new Set([...Object.keys(first), ...Object.keys(second)])];
  return Object.fromEntries(keys.map((key) => {
    const [left, right] = [first[key], second[key]];
    if (typeof left === 'number' && typeof right === 'number') return [key, left + right];
    return [key, isUsage(left) || isUsage(right) ? usageSumOf(left, right) : left ?? right];
  }));
}
