// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// The Hub reads at most 8 signals of up to 80 characters each (MAX_FETCH_SIGNALS / MAX_SIGNAL_LEN in a2aService).
export const MAX_RECALL_SIGNALS = 8;
const MAX_SIGNAL_CHARS = 80;
const MIN_WORD_CHARS = 4;

const ERROR_NAME = /(?<![\p{L}\p{M}\p{N}_])(?:[A-Z][A-Za-z]*(?:Error|Exception)|E[A-Z]{3,})(?![\p{L}\p{M}\p{N}_])/gu;
// Leave CJK text to semantic recall. A whole run can be a sentence, and can border an identifier on either side.
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD = /\p{L}[\p{L}\p{M}\p{N}+#._-]*[\p{L}\p{M}\p{N}+#]/gu;

// Role and workflow preambles repeat these words in every task, so they would outrank the task's own terms.
const STOPWORDS = new Set(`
am an and are as at be but by can did do for had has he her him his how if in is it its may me my
no nor not now of off on or our out per so she the to too up us was we who why you
about above after again against also among another anything around because been before being below between both
cannot could does doing done down during each either else ever every from further have having here into just like
made make many more most much must need needs none only other ought over same should some such than that their
them then there these they this those through under until upon very want were what when where which while will
with within without would your yours yourself always never please using used uses given following ensure
agent agents assistant user users task tasks request requests help helps provide provided respond response
answer answers question questions instruction instructions step steps work working tool tools note redacted
không dùng phản nhé
`.split(/\s+/).filter(Boolean));

function errorNamesOf(text) {
  return [...new Set(text.match(ERROR_NAME) ?? [])];
}

function frequentWordsOf(text) {
  const counts = new Map();
  for (const raw of text.match(WORD) ?? []) {
    const word = raw.toLowerCase();
    if (word.length < MIN_WORD_CHARS || STOPWORDS.has(word)) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word);
}

// Content keywords for the Hub's signal channels: error names first, then the task's most repeated terms.
export function recallSignalsOf(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const words = text.normalize('NFC').replace(CJK, ' ');
  const signals = [];
  const seen = new Set();
  for (const candidate of [...errorNamesOf(words), ...frequentWordsOf(words)]) {
    const key = candidate.toLowerCase();
    if (seen.has(key) || candidate.length > MAX_SIGNAL_CHARS) continue;
    seen.add(key);
    signals.push(candidate);
    if (signals.length === MAX_RECALL_SIGNALS) break;
  }
  return signals;
}

// Short function words carry no topic, but applying the Hub length floor here would discard short IDs.
export function hasOtherWords(tail, term) {
  const rest = term ? tail.replace(term, ' ') : tail;
  // Unlike Hub keywords, a subject can be one ideograph, a variable or a number.
  return (rest.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).some((word) => !STOPWORDS.has(word));
}
