// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { positiveEvidence } from './recall-context.js';

// A sorted, fixed-width table avoids parsing a dictionary or retaining any user text.
const ROW = 63;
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

function vector(table, text) {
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
  if (rows.size < 3 || new Set(missing).size > rows.size / 2) return null;
  const terms = [];
  const values = new Float64Array(256);
  // Long instructions still contribute in full to the mean. Bound pairwise comparisons.
  for (const row of [...rows].sort((a, b) => table[b + 10] - table[a + 10])) {
    const term = new Int8Array(256);
    const weight = table[row + 10];
    // Low-norm words (under 1% of this table) contribute to the mean but cannot anchor a match alone.
    if (terms.length < 16 && weight >= 32) terms.push(term);
    // Each byte packs five signed coefficients as base-three digits.
    let code;
    for (let i = 0; i < 256; i++) {
      if (!(i % 5)) code = table[row + 11 + i / 5];
      term[i] = code % 3 - 1;
      values[i] += weight * term[i];
      code = Math.floor(code / 3);
    }
  }
  return { values, terms, incomplete: missing.length > rows.size / 2 };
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
    if (otherwise === 'conflict') {
      // For a short paraphrase require separate words corroborated in both views.
      if (compact && topic > 0.2 && procedure > 0) {
        const matches = prompt.terms.filter((a) => subject.terms.some((b) => similarity(a, b) >= 0.2)
          && method.terms.some((b) => similarity(a, b) >= 0.2));
        if (matches.length >= 2 || (matches.length && topic > 0.3 && procedure > 0.3)) return 'fallback';
      }
      if (topic > 0.3 && procedure > 0.3
        && prompt.terms.some((a) => subject.terms.filter((b) => similarity(a, b) > 0.4).length >= 2)) return 'fallback';
      return otherwise;
    }
    // Compare both views independently. The middle band preserves the Hub's choice.
    const limit = scriptOf(text) !== scriptOf(details) ? 0.1 : 0.16;
    const low = topic < limit && procedure < limit;
    const split = Math.min(topic, procedure) < 0.1 && Math.max(topic, procedure) < 0.25;
    const titled = positiveEvidence(asset.short_title) && asset.short_title.trim();
    // With no prior turn, one incidental hit can raise just one view above the cutoff.
    const isolatedHit = titled && !previous && split && (topic + procedure) / 2 < limit;
    if ((low || isolatedHit) && similarity(subject.values, method.values) > 0.25) {
      if (previous && (!prior || similarity(prior.values, subject.values) >= limit)) return 'fallback';
      if (!split && (prompt.incomplete || subject.incomplete || method.incomplete)) return 'fallback';
      // A single translated concept can disappear in the mean of a long symptom description.
      const parts = [...subject.terms, ...method.terms];
      const bridge = prompt.terms.some((a) => parts.some((b) => similarity(a, b) >= 0.25));
      if (!bridge) return 'conflict';
      if (low) return 'fallback';
    }
    if (topic > 0.4 && procedure > 0.2) return 'related';
    return topic > 0.2 && procedure > 0.2 ? 'fallback' : 'weak';
  };
}
