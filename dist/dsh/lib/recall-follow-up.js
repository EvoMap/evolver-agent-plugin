// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { recallSignalsOf } from './recall-signals.js';

const REFERENCE = /(?<![\p{L}\p{M}\p{N}_])(?:that|those|this|these|it|same|ấy|đó|này|kia)(?![\p{L}\p{M}\p{N}_])|那个|这个|刚才|上面/iu;

const GENERIC = /^(?:write|check|show|explain|review|update|create|instead|redacted|kiểm|viết)$/;

// Only a short reference with at most one topic needs disambiguation. The
// session's original task may be stale and an answer may introduce a new topic.
export function followUpOf(text, context, signals) {
  if (context?.trigger !== 'turn_start' || !Array.isArray(context.recent_turns)
    || text.length > 120 || !REFERENCE.test(text.normalize('NFC'))) return null;
  const previous = context.recent_turns.findLast((message) => message?.role === 'user')?.text;
  if (typeof previous !== 'string' || !previous) return null;

  const current = signals.filter((word) => !REFERENCE.test(word) && !GENERIC.test(word));
  const term = current[0] ?? '';
  // Error names retain case in recallSignalsOf and already identify a specific problem.
  if (current.length > 1 || term !== term.toLowerCase()) return null;
  const anchors = recallSignalsOf(previous.replace(/(Evolver reuse):\s*\w+\s*\|\s*path:.*/i, '$1'))
    .filter((word) => !GENERIC.test(word) && !REFERENCE.test(word) && word.toLowerCase() !== term);
  return anchors.length ? { term, anchors } : null;
}
