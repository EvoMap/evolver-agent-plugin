// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Hosts report a failed model call as the text their CLI or SDK printed; this is the one place that text is read.

export const MODEL_ERROR = Object.freeze({ RATE_LIMITED: 'rate_limited', BLOCKED: 'blocked', FAILED: 'failed' });

const UNAVAILABLE_REASONS = new Set(['route_unresolved', 'route_changed', 'credential_missing', 'auth_unsupported', 'unsafe_runtime',
  'template_unsupported', 'protocol_unsupported', 'model_unsupported']);
const RATE_LIMITED = /\b429\b|too many requests|rate[ _-]?limit|no (?:healthy )?deployments? (?:are )?available/i;
const AUTH_FAILED = /\b401\b|unauthori[sz]ed|authenticat(?:e|ion)|invalid[ _-]?api[ _-]?key|api key (?:is )?(?:invalid|missing)|not (?:logged|signed) in/i;
const NOT_ALLOWED = /\b403\b|forbidden|not allowed|(?:allow|white)[ _-]?list|permission denied|access denied|not (?:authorized|permitted) to (?:use|access)/i;
const RETRY_AFTER = /(?:retry[ _-]?after|try again in)["':=\s]*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?\b/i;
const UNIT_MS = { ms: 1, millisecond: 1, milliseconds: 1, s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000, m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000 };

/** How long the message asks to wait, in ms (a bare number is seconds, as in the Retry-After header), or null. */
function retryAfterMsOf(message) {
  const match = RETRY_AFTER.exec(message);
  return match ? Math.round(Number(match[1]) * UNIT_MS[(match[2] ?? 's').toLowerCase()]) : null;
}

/**
 * A failed model call as a value: `rate_limited` (HTTP 429 or no deployment available, with the wait it asked for or
 * null), `blocked` (this model cannot serve this account: `auth_failed`, `not_allowed`, or a runtime's
 * MODEL_UNAVAILABLE reason) or `failed` (anything else, which a later try may fix).
 */
export function modelErrorOf(error) {
  if (error?.code === 'MODEL_UNAVAILABLE' && UNAVAILABLE_REASONS.has(error.reason)) return { kind: MODEL_ERROR.BLOCKED, reason: error.reason };
  const message = String(error?.message ?? error ?? '');
  if (RATE_LIMITED.test(message)) return { kind: MODEL_ERROR.RATE_LIMITED, retryAfterMs: retryAfterMsOf(message) };
  if (AUTH_FAILED.test(message)) return { kind: MODEL_ERROR.BLOCKED, reason: 'auth_failed' };
  if (NOT_ALLOWED.test(message)) return { kind: MODEL_ERROR.BLOCKED, reason: 'not_allowed' };
  return { kind: MODEL_ERROR.FAILED };
}
