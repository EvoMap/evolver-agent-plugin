// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { lastUserText, requestBody } from './recall-context.js';
import { hasOtherWords, recallSignalsOf } from './recall-signals.js';

const REFERENCE = /(?<![\p{L}\p{M}\p{N}_])(?:that|those|this|these|it|same|ấy|đó|này|kia)(?![\p{L}\p{M}\p{N}_])|那个|这个|刚才|上面/iu;

// A final time modifier describes when to act. Keep it in the query but outside the object.
const WHEN = /(?:^|[ ,])(now|soon|later|today|tonight|tomorrow|yesterday|immediately|afterwards?)$/u;

const GENERIC = /^(?:use|write|check|show|explain|review|update|create|instead|redacted|kiểm|viết)$/;

// These say to run or look at the object, whichever domain it belongs to; any other action narrows down which one.
const VAGUE_ACTION = /^(?:test|rerun|retry|inspect|validate|verify|open|read|view|apply|call|trigger|change)$/;

// Only a short reference with at most one topic needs disambiguation. The
// session's original task may be stale and an answer may introduce a new topic.
export function followUpOf(text, context, signals) {
  if (context?.trigger !== 'turn_start' || text.length > 120) return null;
  const prompt = requestBody(text.normalize('NFC').toLowerCase());
  const reference = REFERENCE.exec(prompt);
  if (!reference) return null;
  const previous = lastUserText(context);
  if (typeof previous !== 'string' || !previous) return null;

  // In an imperative, the single word before a determiner is the action, regardless of its length.
  // A trailing reference in other languages can instead point back to the preceding term.
  const before = prompt.slice(0, reference.index).trim();
  const tail = prompt.slice(reference.index + reference[0].length).trim();
  const when = WHEN.exec(tail);
  const subject = when ? tail.slice(0, when.index).trim() : tail;
  const action = /^(?:this|that|these|those)$/u.test(reference[0]) && subject ? before : '';
  const current = signals.filter((word) => !REFERENCE.test(word) && !GENERIC.test(word)
    && word !== action && word !== when?.[1]);
  const term = current[0] ?? '';
  // Error names retain case in recallSignalsOf and already identify a specific problem.
  if (current.length > 1 || term !== term.toLowerCase()) return null;
  // A missing signal can be an unsegmented phrase or a short identifier, not a bare reference.
  const object = term && subject.endsWith(term) ? subject.replace(/^的\s*/u, '') : subject;
  if (hasOtherWords(object, term)) return null;
  const anchors = recallSignalsOf(previous.replace(/(Evolver reuse):\s*\w+\s*\|\s*path:.*/i, '$1'))
    .filter((word) => !GENERIC.test(word) && !REFERENCE.test(word) && word.toLowerCase() !== term);
  const specificAction = signals.includes(action) && !GENERIC.test(action) ? action : '';
  return anchors.length ? { term, action: specificAction, narrowsTerm: Boolean(specificAction) && !VAGUE_ACTION.test(specificAction), anchors } : null;
}
