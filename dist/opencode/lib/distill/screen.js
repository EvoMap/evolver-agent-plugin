// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { jsonIn } from './model-json.js';

// A portable point is worth sharing only if a strong model told just its trigger would not say it already. The Proxy
// cannot call a model, so the plugin samples that trigger-only answer SCREEN_SAMPLES times and judges each.

export const SCREEN_SAMPLES = 3;
const ANSWER_MAX_CHARS = 8000;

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

/** Whether most trigger-only answers already said it: the Proxy refuses such a point as `not_novel`. */
export const isCommonKnowledge = (votes) => votes.filter((vote) => vote === true).length * 2 > SCREEN_SAMPLES;

/**
 * The point's screen, `{ samples: [{ answer, covered }] }`, from `ask(prompt) → answer`: SCREEN_SAMPLES of them, or
 * fewer once most are covered, since the rest cannot change that verdict. Null when an answer is empty or a judgment
 * is no yes or no.
 */
export async function screenOf(point, ask) {
  const samples = [];
  while (samples.length < SCREEN_SAMPLES && !isCommonKnowledge(samples.map(({ covered }) => covered))) {
    const answer = String(await ask(baselinePromptOf(point))).trim().slice(0, ANSWER_MAX_CHARS);
    if (!answer) return null;
    const covered = jsonIn(await ask(coveredPromptOf(point, answer)))?.covered;
    if (typeof covered !== 'boolean') return null;
    samples.push({ answer, covered });
  }
  return { samples };
}
