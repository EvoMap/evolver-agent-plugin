// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

/** The first JSON object in a model's answer, or null. */
export function jsonIn(text) {
  const found = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!found) return null;
  try {
    return JSON.parse(found[0]);
  } catch {
    return null;
  }
}

/** What a judge sees of a point: its claim, never its evidence, scope or the record it came from. */
export const claimOf = ({ surface, trigger, insight, action, applies_when: appliesWhen, not_when: notWhen }) => ({
  surface, trigger, insight, action, applies_when: appliesWhen, not_when: notWhen,
});

export const extractPromptOf = (instructions, numberedRecord) => `${instructions.trim()}\n\nWORK RECORD (numbered lines):\n${numberedRecord}\n`;

export const baselinePromptOf = ({ surface, trigger }) => [
  `You are a senior engineer. Using ${surface}, you observe:`,
  `"${trigger}"`,
  'In at most 5 sentences: what is going on and what exactly do you do? Be concrete.',
].join('\n');

export const coveredPromptOf = (point, answer) => [
  'A knowledge item claims a non-obvious fact. A model that saw ONLY the trigger answered as shown. Does that answer',
  'already contain the item\'s key fact and fix (same root cause, same concrete action)? Answer JSON only: {"covered": true|false}',
  '',
  'ITEM:',
  JSON.stringify({ surface: point.surface, trigger: point.trigger, insight: point.insight, action: point.action }),
  '',
  'TRIGGER-ONLY ANSWER:',
  answer,
].join('\n');

export const judgePromptOf = (point, answer) => `You grade knowledge items for a cross-project knowledge network for coding agents. Be strict; most items should fail.

ITEM:
${JSON.stringify(claimOf(point), null, 2)}

WHAT A STRONG MODEL ALREADY ANSWERS WITHOUT THIS ITEM (given only the trigger):
${answer}

Score each 0-2 and answer JSON only:
{"transferable": 0-2 (2 = useful in an unrelated project with this public tool; 0 = only meaningful in the original project),
 "novel": 0-2 (2 = the baseline answer above misses or contradicts the key point; 0 = the baseline already says it),
 "actionable": 0-2 (2 = concrete commands/keys/options; 0 = generic advice),
 "correct": 0-2 (2 = consistent with how the tool actually behaves; 0 = dubious or wrong),
 "leak": true|false (contains project-specific paths, names, URLs, numbers),
 "boilerplate": true|false (mostly generic process advice),
 "keep": true|false (keep only if transferable=2, novel>=1, actionable>=1, correct=2, no leak, no boilerplate),
 "why": "<one sentence>"}`;

export const duplicatesPromptOf = (points) => [
  'Group items that state the SAME root fact. JSON only: {"groups": [[indices], ...]} for groups of size >= 2.',
  '',
  ...points.map((point, index) => `${index}. [${point.surface}] ${point.insight}`),
].join('\n');
