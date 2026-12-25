// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { withoutSecrets } from './redact.js';

// The agent's own word on a strategy it was given: its answer ends with one line the person reads,
//   Evolver reuse: <verdict> | path: <shorter|same|longer> | tokens: <saved|same|cost> | quality: <better|same|worse> — <why>
// This claim cannot validate reuse. An explicit unused verdict excludes the strategy from the turn's evidence.

export const SELF_ASSESSMENT_INSTRUCTION = [
  'When you finish, end your final answer with one line for the person, in this exact shape:',
  '"Evolver reuse: <positive|neutral|negative|unused> | path: <shorter|same|longer> | tokens: <saved|same|cost> |',
  'quality: <better|same|worse> — <one short reason, in the person\'s language>". Judge honestly whether the strategy',
  'shortened your reasoning or caused a detour, saved or cost tokens, and made the result better or worse; say unused',
  'when it did not apply.',
].join(' ');

// Emphasis an agent may wrap the marker, the verdict or the whole line in: `**`, `__`, `*`, `_` and backticks.
const EMPHASIS = /[*_`]+/g;
const LINE = /^[^\p{L}\p{N}]*evolver\s+reuse\s*[:：]\s*(.+)$/imu;
// Null-prototype tables: a word like `constructor` or `__proto__` is no verdict or level.
const table = (entries) => Object.assign(Object.create(null), entries);
const VERDICTS = table({ positive: 'positive', neutral: 'neutral', negative: 'negative', unused: 'unused', 正向: 'positive', 中性: 'neutral', 负向: 'negative', 未使用: 'unused' });
const LEVELS = table({
  path: table({ shorter: 'shorter', same: 'same', longer: 'longer', 更短: 'shorter', 不变: 'same', 更长: 'longer' }),
  tokens: table({ saved: 'saved', same: 'same', cost: 'cost', 节省: 'saved', 不变: 'same', 增加: 'cost' }),
  quality: table({ better: 'better', same: 'same', worse: 'worse', 更好: 'better', 不变: 'same', 更差: 'worse' }),
});
const lookup = (entries, word) => (typeof word === 'string' && word ? entries[word.toLowerCase()] ?? entries[word] : undefined);

// An agent that wrote prose instead of the fields still says something; these read the usual wording of each.
const GUESSES = {
  path: [
    [/(?:shorten|fewer\s+(?:steps|detours|tool calls)|skipped|straight|direct|少走弯路|更快定位|少了.{0,6}(?:步|调用))/i, 'shorter'],
    [/(?:detour|misled|wrong\s+direction|extra\s+steps|走了弯路|误导|绕路|多了.{0,6}(?:步|调用))/i, 'longer'],
  ],
  tokens: [
    [/(?:sav(?:e|ed|ing)\s+tokens|fewer\s+tokens|less\s+tokens|省.{0,4}token|token.{0,4}(?:少|降))/i, 'saved'],
    [/(?:more\s+tokens|extra\s+tokens|cost\s+tokens|token.{0,4}(?:多|升|增)|多.{0,4}token)/i, 'cost'],
  ],
  quality: [
    [/(?:same\s+quality|quality\s+(?:unchanged|the\s+same)|质量.{0,4}(?:不变|没变|相同))/i, 'same'],
    [/(?:better|improved|more\s+accurate|higher\s+quality|质量.{0,4}(?:更好|提升|提高)|更准确|更完整)/i, 'better'],
    [/(?:worse|lower\s+quality|less\s+accurate|质量.{0,4}(?:下降|变差)|更差)/i, 'worse'],
  ],
};

const REASON_MAX_CHARS = 280;
const REASON_SPLIT = /\s+[—–-]{1,2}\s+|\s*[—–]\s*/;

const guessOf = (rules, text) => rules.find(([pattern]) => pattern.test(text))?.[1] ?? 'unknown';

function fieldsOf(head) {
  const parts = head.split('|').map((part) => part.trim()).filter(Boolean);
  const verdict = lookup(VERDICTS, parts[0]);
  const fields = {};
  for (const part of parts.slice(1)) {
    const [key, value] = part.split(/\s*[:：]\s*/);
    const levels = lookup(LEVELS, key);
    const level = levels ? lookup(levels, value) : undefined;
    if (level) fields[key.toLowerCase()] = level;
  }
  return { verdict, fields };
}

/**
 * The agent's self-assessment in a turn's answer, `{ verdict, path, tokens, quality, reason }`, or null when the answer
 * holds no `Evolver reuse:` line with a known verdict. The last such line counts; markdown emphasis anywhere on it is
 * ignored. A dimension the line does not name is guessed from the reason's wording, else `unknown`. The reason is
 * free text from the model: it is redacted and cut short for the person, and never leaves this machine (see
 * `reportedSelfAssessmentOf`).
 */
export function selfAssessmentOf(answer) {
  const lines = String(answer ?? '').split('\n').map((line) => line.replace(EMPHASIS, '')).filter((line) => LINE.test(line));
  if (lines.length === 0) return null;
  const body = LINE.exec(lines.at(-1))[1].trim();
  const split = body.split(REASON_SPLIT);
  const head = split[0];
  const reason = withoutSecrets(split.slice(1).join(' — ').trim()).slice(0, REASON_MAX_CHARS);
  const leading = head.match(/^(\S+)\s*(.*)$/) ?? [];
  const { verdict, fields } = fieldsOf(head.includes('|') ? head : leading[1] ?? '');
  if (!verdict) return null;
  // A line with no fields and no dash keeps its prose after the verdict as the reason.
  const why = reason || withoutSecrets(head.includes('|') ? '' : (leading[2] ?? '').replace(/^[-—–:：,，]\s*/, '')).slice(0, REASON_MAX_CHARS);
  const dimension = (key) => fields[key] ?? guessOf(GUESSES[key], why);
  return { verdict, path: dimension('path'), tokens: dimension('tokens'), quality: dimension('quality'), reason: why };
}

export function closingAssessmentOf(answer) {
  const text = String(answer ?? '').trimEnd();
  const closing = text.slice(text.lastIndexOf('\n') + 1);
  return /^\s*>/.test(closing) ? null : selfAssessmentOf(closing);
}

// Keep only the closing verdict's enums beyond the host's cap. A cut must not make an example the closing line.
export function boundedAnswerOf(text, limit) {
  if (text.length <= limit) return text;
  const assessment = closingAssessmentOf(text);
  if (!assessment) return text.slice(0, limit - 2) + '\n…';
  const { verdict, path, tokens, quality } = assessment;
  const suffix = `\nEvolver reuse: ${verdict} | path: ${path} | tokens: ${tokens} | quality: ${quality}`;
  const body = text.slice(0, text.trimEnd().lastIndexOf('\n') + 1);
  return body.slice(0, limit - suffix.length) + suffix;
}

/**
 * What a reuse report carries of a self-assessment: the closed enums only, marked as the agent's claim. The free-text
 * reason stays with the person: it is model output that may name people, hosts or data, and redaction catches only
 * known secret shapes.
 */
export function reportedSelfAssessmentOf(assessment) {
  if (!assessment) return null;
  const { verdict, path, tokens, quality } = assessment;
  return { verdict, path, tokens, quality, reported_by: 'agent' };
}

/** The sentence a report's reason gains from a self-assessment, enums only, or '' without one. */
export function selfAssessmentPhraseOf(assessment) {
  if (!assessment) return '';
  const { verdict, path, tokens, quality } = assessment;
  return ` The agent judged the strategy ${verdict} (path ${path}, tokens ${tokens}, quality ${quality}).`;
}
