// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { RETRY_BASE_MS, RETRY_MAX_MS } from './range.js';

// What a model call that threw says about whether trying the same range again can ever help. The relay hands a failed
// completion over as a plain Error carrying only the gateway's text, so the text is read as well as `status`/`code`.
//
// A refusal (the model is not in the organization's allowlist, or the credential is refused) is the same on every try:
// the range is parked, not spent. A throttle (429, no deployment available) passes by itself: the range waits it out,
// not spent either. Everything else stays an ordinary failure.

export const MODEL_REFUSALS = Object.freeze({ NOT_ALLOWED: 'model_not_allowed', AUTH_REJECTED: 'model_auth_rejected' });
export const MODEL_THROTTLED = 'rate_limited';
// Never act on more than the head of a message: a gateway body can carry a whole page.
const READ_CHARS = 2_000;
const MIN_THROTTLE_WAIT_MS = 60 * 1000;

const NOT_ALLOWED = /\ballow-?list\b|\bmodel[_ ]not[_ ]allowed\b|\bnot (?:allowed|permitted) to (?:use|access) (?:the |this )?model\b/i;
const AUTH_REJECTED = /\b(?:unauthori[sz]ed|forbidden|invalid[ _-]?api[ _-]?key|incorrect api key|authentication[ _](?:error|failed|required)|permission[ _](?:denied|error)|access denied)\b/i;
const THROTTLED = /\b429\b|rate[ _-]?limit|too many requests|\bno (?:\w+ )?deployments?\b[^.]{0,40}\bavailable\b|\bno available deployments?\b/i;
const RETRY_AFTER = [/\bretry[- ]after\b["':= ]+(\d+(?:\.\d+)?)/i, /\b(?:try|retry) again in (\d+(?:\.\d+)?) ?(?:s|sec|secs|seconds)\b/i];

const textOf = (error) => String(error?.message ?? error ?? '').slice(0, READ_CHARS);
const statusOf = (error) => Number(error?.status ?? error?.statusCode);

/** `model_not_allowed` or `model_auth_rejected` when the upstream refused the model or its credential; otherwise null. */
export function modelRefusalReason(error) {
  const text = textOf(error);
  if (NOT_ALLOWED.test(text) || error?.code === 'model_not_allowed') return MODEL_REFUSALS.NOT_ALLOWED;
  if (statusOf(error) === 401 || statusOf(error) === 403 || AUTH_REJECTED.test(text)) return MODEL_REFUSALS.AUTH_REJECTED;
  return null;
}

function retryAfterSecondsOf(error) {
  const given = Number(error?.retryAfter);
  if (Number.isFinite(given) && given >= 0) return given;
  const text = textOf(error);
  for (const pattern of RETRY_AFTER) {
    const seconds = Number(pattern.exec(text)?.[1]);
    if (Number.isFinite(seconds)) return seconds;
  }
  return null;
}

/**
 * How long to wait when the upstream throttled the call (429, no deployment available), in ms: its own retry-after
 * where it names one (at least a minute, at most RETRY_MAX_MS), else RETRY_BASE_MS; null when the call was not throttled.
 */
export function throttleWaitMs(error) {
  if (statusOf(error) !== 429 && !THROTTLED.test(textOf(error))) return null;
  const seconds = retryAfterSecondsOf(error);
  return seconds === null ? RETRY_BASE_MS : Math.min(Math.max(seconds * 1000, MIN_THROTTLE_WAIT_MS), RETRY_MAX_MS);
}
