// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { positiveEvidence } from './recall-context.js';

// A sorted, fixed-width table avoids parsing a dictionary or retaining any user text.
const ROW = 63;
const MAX_TERMS = 16;
function find(table, word) {
  if (Buffer.byteLength(word) > 10) return -1;
  const key = Buffer.alloc(10);
  key.write(word);
  let low = 0, high = table.length / ROW;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const offset = mid * ROW;
    const order = table.compare(key, 0, key.length, offset, offset + key.length);
    if (order === 0) return offset;
    if (order < 0) low = mid + 1;
    else high = mid;
  }
  return -1;
}

function vector(table, text, minimum = 3) {
  if (text.length > 2048) return null;
  const rows = new Set();
  const missing = [];
  const words = text.normalize('NFC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{M}]&&\P{Script=Han}]+/gv) ?? [];
  for (let word of words) {
    if (/^\p{Script=Han}/u.test(word)) {
      while (word) {
        let n = Math.min(3, word.length), row;
        while (n && (row = find(table, word.slice(0, n))) < 0) n--;
        if (n) rows.add(row);
        else missing.push(word[0]);
        word = word.slice(n || 1);
      }
    } else if (word.length >= 3) {
      let row = find(table, word);
      if (row < 0) row = find(table, word.replace(/(?<=[a-z]{4})(ing|ed|es|s)$/, ''));
      if (row >= 0) rows.add(row);
      else missing.push(word);
    }
  }
  // Count distinct words on both sides. Repeated gaps still warrant caution for borderline matches.
  if (rows.size < minimum || new Set(missing).size > rows.size / 2) return null;
  // Keep the ranking window unchanged. Check up to twice as many words before excluding a Gene.
  const allTerms = [];
  const values = new Float64Array(256);
  // Long instructions still contribute in full to the mean. Bound pairwise comparisons.
  for (const row of [...rows].sort((a, b) => table[b + 10] - table[a + 10])) {
    const term = new Int8Array(256);
    const weight = table[row + 10];
    // Low-norm words (under 1% of this table) contribute to the mean but cannot anchor a match alone.
    if (allTerms.length < MAX_TERMS * 2 && weight >= 32) allTerms.push(term);
    // Each byte packs five signed coefficients as base-three digits.
    let code;
    for (let i = 0; i < 256; i++) {
      if (!(i % 5)) code = table[row + 11 + i / 5];
      term[i] = code % 3 - 1;
      values[i] += weight * term[i];
      code = Math.floor(code / 3);
    }
  }
  // Canonicalize cue identity only. Ties in the bounded term list retain text order.
  const key = minimum < 3 ? [...rows].sort().join() : null;
  const terms = allTerms.length > MAX_TERMS ? allTerms.slice(0, MAX_TERMS) : allTerms;
  const covered = !missing.length && rows.size === terms.length;
  const hasReliableCoverage = rows.size <= MAX_TERMS && missing.length <= 1;
  // Missing words or a preamble dominated by low-weight terms can hide a short task.
  const dense = !missing.length && terms.length >= rows.size * 0.75;
  const completeTerms = rows.size <= MAX_TERMS * 2 && allTerms.length >= minimum ? allTerms : null;
  return { values, terms, key, covered, hasReliableCoverage, dense, completeTerms, incomplete: missing.length > rows.size / 2 };
}

function similarity(a, b) {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < 256; i++) {
    dot += a[i] * b[i];
    aa += a[i] ** 2;
    bb += b[i] ** 2;
  }
  return dot / Math.sqrt(aa * bb);
}

// Reordered or repeated descriptions of one cue are still one piece of evidence.
function signalScores(table, prompt, signals, titled) {
  const scores = new Map();
  for (const signal of signals.filter(positiveEvidence)) {
    const cue = vector(table, signal, titled ? 1 : 2);
    scores.set(cue?.key, cue && similarity(prompt.values, cue.values));
  }
  return [...scores.values()];
}

// One translated concept can be more informative than the mean of a long prompt.
function wordSupport(prompt, subject, method) {
  let isolated = false, shared = false;
  for (const term of prompt.terms) {
    const best = (view) => Math.max(0, ...view.terms.map((other) => similarity(term, other)));
    const label = best(subject), step = best(method);
    const peak = Math.max(label, step);
    if (peak >= 0.3 || (isolated && peak >= 0.25)) return 'strong';
    if (peak >= 0.25) isolated = true;
    if ((label + step) / 2 >= 0.2) shared = true;
  }
  if (isolated) return shared ? 'strong' : 'isolated';
  return shared ? 'shared' : 'none';
}

function matchesTerm(term, terms, cutoff) {
  return terms.some((other) => similarity(term, other) >= cutoff);
}

// A product inside a translation can be incidental. Require a complete
// trigger and two separate words in the request backed by the steps.
function translatedTrigger(table, prompt, method, signals) {
  const matches = prompt.terms.filter((term) => matchesTerm(term, method.terms, 0.2));
  return matches.length >= 2 && signals.filter(positiveEvidence).some((signal) => {
    // A version or short identifier dropped by vector() may distinguish products.
    if (/\p{N}|(?<!\p{L})[a-z]{1,2}(?!\p{L})/iu.test(signal)) return false;
    const cue = vector(table, signal, 2);
    if (!cue?.covered || cue.terms.length < 2 || similarity(prompt.values, cue.values) < 0.2) return false;
    return cue.terms.every((term) => matchesTerm(term, matches, 0.16))
      && matches.filter((term) => matchesTerm(term, cue.terms, 0.16)).length >= 2
      && matches.some((term) => matchesTerm(term, cue.terms, 0.25));
  });
}

function detailedRequest(text, prompt) {
  if (!prompt.hasReliableCoverage || prompt.terms.length < 5) return false;
  // Short Latin syllables can have lost tone marks.
  return scriptOf(text) !== 'plain' || new Set(text.toLowerCase().match(/[a-z]{6,}/g)).size >= 2;
}

// A single pair can match by chance. Check whether a whole view supports
// a request word or the whole request supports that same candidate word.
function isolatedMismatch(prompt, subject, method) {
  return [subject, method].every((view) => !matchesTerm(view.values, prompt.terms, 0.2)
    && !view.terms.some((term) => similarity(term, prompt.values) >= 0.16
      && matchesTerm(term, prompt.terms, 0.25)));
}

// A step word can resemble the request yet be unrelated to the Gene's own topic.
function incidentalStep(prompt, subject, method, limit) {
  const topic = subject.completeTerms, steps = method.completeTerms;
  if (!prompt.dense || !topic || !steps || matchesTerm(subject.values, prompt.terms, 0.2)) return false;
  let marginal = false;
  for (const term of prompt.terms) {
    for (const other of topic) {
      const score = similarity(term, other);
      if (score >= 0.2) return false;
      if (score >= 0.16) marginal = true;
    }
  }
  const hits = steps.filter((term) => matchesTerm(term, prompt.terms, 0.25));
  if (!hits.length) return !marginal;
  if (hits.length > 1 || (marginal && matchesTerm(hits[0], topic, 0.16))) return false;
  const words = prompt.terms.filter((term) => similarity(term, hits[0]) >= 0.25);
  // Keep even weak subject evidence on the request side, particularly across languages.
  return words.length === 1 && similarity(words[0], hits[0]) < 0.4 && !matchesTerm(words[0], topic, limit);
}

// A shared action in the title is insufficient if the summary, triggers
// and steps agree on another task. Keep any evidence of a paraphrase.
function unsupportedAction(table, prompt, method, asset, translated) {
  const triggers = vector(table, asset.signals_match.filter(positiveEvidence).join(' '));
  if (!triggers || similarity(prompt.values, triggers.values) >= 0.2) return false;
  const summary = vector(table, [asset.nl_summary, asset.summary].filter(positiveEvidence).join(' '));
  return summary && !prompt.terms.some((term) => matchesTerm(term, summary.terms, 0.25)
    || matchesTerm(term, triggers.terms, 0.2) || matchesTerm(term, method.terms, translated ? 0.2 : 0.25));
}

// Script and diacritics can justify extra caution, never a veto.
function scriptOf(s) {
  if (/\p{Script=Han}/u.test(s)) return 'han';
  return /\p{M}/u.test(s.normalize('NFD')) ? 'accented' : 'plain';
}

// No global prompt cache. Only ambiguous remote matches load the table, once per process.
export function semanticFit(text, previous, compact = false) {
  let pending;
  return async (asset, steps, otherwise = 'fallback') => {
    if (text.length > 2048 || ![asset.summary, asset.nl_summary].some((s) => positiveEvidence(s) && s.trim())) return otherwise;
    pending ??= import('./recall-lexicon.js').then(({ default: table }) =>
      ({ table, prompt: vector(table, text), prior: typeof previous === 'string' && vector(table, previous) }), () => null);
    const data = await pending;
    if (!data?.prompt) return otherwise;
    const { table, prompt, prior } = data;
    const details = [asset.short_title, asset.nl_summary, asset.summary, ...asset.signals_match]
      .filter(positiveEvidence).join(' ');
    const subject = vector(table, details);
    const method = vector(table, steps.filter(positiveEvidence).join(' '));
    if (!subject || !method) return otherwise;
    const topic = similarity(prompt.values, subject.values);
    const procedure = similarity(prompt.values, method.values);
    const translated = scriptOf(text) !== scriptOf(details);
    if (otherwise === 'conflict') {
      // For a short paraphrase require separate words corroborated in both views.
      if (compact && topic > 0.2 && procedure > 0) {
        const matches = prompt.terms.filter((a) => matchesTerm(a, subject.terms, 0.2)
          && matchesTerm(a, method.terms, 0.2));
        if (matches.length >= 2 || (matches.length && topic > 0.3 && procedure > 0.3)) return 'fallback';
      }
      if (topic > 0.3 && procedure > 0.3
        && prompt.terms.some((a) => subject.terms.filter((b) => similarity(a, b) > 0.4).length >= 2)) return 'fallback';
      if (translated && procedure > 0.1 && translatedTrigger(table, prompt, method, asset.signals_match)) return 'fallback';
      return otherwise;
    }
    // Compare both views independently. The middle band preserves the Hub's choice.
    const limit = translated ? 0.1 : 0.16;
    const low = topic < limit && procedure < limit;
    const split = Math.min(topic, procedure) < 0.1 && Math.max(topic, procedure) < 0.25;
    const titled = positiveEvidence(asset.short_title) && asset.short_title.trim();
    // With no prior turn, one incidental hit can raise just one view above the cutoff.
    const isolatedHit = titled && !previous && split && (topic + procedure) / 2 < limit;
    const marginal = !previous && topic < 0.2 && procedure < 0.25;
    let cachedScores;
    const cues = () => cachedScores ??= signalScores(table, prompt, asset.signals_match, titled);
    if ((low || isolatedHit || marginal) && similarity(subject.values, method.values) > 0.25) {
      if (previous && (!prior || similarity(prior.values, subject.values) >= limit)) return 'fallback';
      const incomplete = prompt.incomplete || subject.incomplete || method.incomplete;
      if (low && !split && incomplete) return 'fallback';
      const support = wordSupport(prompt, subject, method);
      const wordMatch = support === 'strong' || support === 'isolated';
      if (titled && marginal && !incomplete && prompt.terms.length >= 3
        && cues().filter(Number.isFinite).length >= 2) {
        if ((!translated || !wordMatch) && unsupportedAction(table, prompt, method, asset, translated)) return 'conflict';
        // An isolated pair alone can only be dismissed below the stricter translation cutoff.
        const unsupported = support === 'isolated' ? Math.max(topic, procedure) < 0.1 : support === 'none' && !translated;
        if ((unsupported || topic < limit) && detailedRequest(text, prompt)
          && cues().every((x) => x === null || x < limit)) {
          if (unsupported && isolatedMismatch(prompt, subject, method)) return 'conflict';
          if (topic < limit && incidentalStep(prompt, subject, method, limit)) return 'conflict';
        }
      }
      if (wordMatch) return low ? 'fallback' : 'weak';
      if (low || isolatedHit) return 'conflict';
      // Short translations may express the entire task through a single concept.
      if (!incomplete && (!translated || (prompt.terms.length >= 5 && support === 'none'))) {
        // Where the same word has support in both views, even a weak cue is enough.
        const cutoff = support === 'shared' ? 0.1 : 0.25;
        const scores = cues();
        if (scores.length >= 2 && scores.every((x) => x !== null && x < cutoff)) return 'conflict';
      }
    }
    if (topic > 0.4 && procedure > 0.2) return 'related';
    if (topic > 0.3 && procedure > 0.2 && cues().filter((x) => x >= 0.25).length >= 2) return 'related';
    return topic > 0.2 && procedure > 0.2 ? 'fallback' : 'weak';
  };
}
