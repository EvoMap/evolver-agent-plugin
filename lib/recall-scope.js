// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { errorNamesOf } from './recall-signals.js';

// Compare explicit subjects, never counts of shared words. Unknown subjects
// and translations without a recognisable conflict keep the Hub's decision.
const retrieval = /\b(?:recall|retriev(?:e|ing|al)|rerank(?:ing)?)\b|truy xuất|召回|检索/iu;
const retrievalContext = /\b(?:genes?|evolver|memory|memories|plugin|inject(?:ion)?|rank(?:ing)?|relevance|candidates?|embeddings?)\b|bộ nhớ|记忆|插件|候选|排序/iu;
const subjects = [
  retrieval,
  /\b(?:pars(?:e|er|ing)|delimit(?:er|ed)|csv|field names?|header fields?|column headers?|comma[- ]separated)\b|phân tích cú pháp|tên (?:trường|cột)|tách chuỗi|解析器|字段名/iu,
  /\b(?:social media|video hooks?|content calendar|marketing campaign)\b|mạng xã hội|社交媒体|短视频/iu,
];

function evidence(fields) {
  const topics = new Set();
  const errors = new Set();
  for (const field of fields) {
    if (typeof field !== 'string' || /^\s*(?:\d+\.\s*)?Do not use when\b/i.test(field)) continue;
    const text = field.normalize('NFC');
    for (const topic of subjects) if (topic.test(text)) topics.add(topic);
    for (const name of errorNamesOf(text)) errors.add(name);
  }
  return { topics, errors };
}

export function fitsRequest(text, context, stepsOf) {
  if (context?.trigger !== 'turn_start') return () => true;
  const prompt = text.normalize('NFC');
  const request = evidence([prompt]);
  // "I recall" and product recalls need not concern memory retrieval.
  if (!retrievalContext.test(prompt)) request.topics.delete(retrieval);
  if (!request.topics.size) return () => true;
  const switched = /\bswitch to\b|chuyển sang|切换到/iu.test(prompt);
  const previous = !switched && Array.isArray(context.recent_turns)
    ? context.recent_turns.findLast((message) => message?.role === 'user')?.text : null;
  const prior = evidence([previous]);

  return (asset) => {
    if (asset.recall?.source === 'local' || asset.recall?.trial === true) return true;
    if (!Array.isArray(asset.signals_match) || !asset.signals_match.length) return true;
    const triggers = evidence(asset.signals_match);
    const conditions = Array.isArray(asset.preconditions) ? asset.preconditions : [];
    const details = evidence([asset.short_title, asset.nl_summary, asset.summary, ...conditions]);

    // A trigger alone may be incidental. An error may wrap another error,
    // so matching diagnostics support a candidate but differing ones never veto it.
    const conflict = [...triggers.topics].some((topic) =>
      details.topics.has(topic) && !request.topics.has(topic) && !prior.topics.has(topic));
    if (!conflict) return true;
    // A strategy can link two subjects, e.g. parsing a retrieval response.
    const supports = (source) => [...request.topics].some((topic) => source.topics.has(topic))
      || [...source.errors].some((error) => request.errors.has(error) || prior.errors.has(error));
    return supports(triggers) || supports(details) || supports(evidence(stepsOf(asset)));
  };
}
