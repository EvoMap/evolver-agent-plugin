// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

/** What a judge sees of a point: its claim, never its evidence, scope or the record it came from. */
export const claimOf = ({ surface, trigger, insight, action, applies_when: appliesWhen, not_when: notWhen }) => ({
  surface, trigger, insight, action, applies_when: appliesWhen, not_when: notWhen,
});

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
