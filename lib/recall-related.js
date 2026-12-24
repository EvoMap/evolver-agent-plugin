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
  let missing = 0;
  const words = text.normalize('NFC').toLowerCase().match(/\p{Script=Han}+|[[\p{L}\p{M}]&&\P{Script=Han}]+/gv) ?? [];
  for (let word of words) {
    if (/^\p{Script=Han}/u.test(word)) {
      while (word) {
        let n = Math.min(3, word.length), row;
        while (n && (row = find(table, word.slice(0, n))) < 0) n--;
        if (n) rows.add(row);
        word = word.slice(n || 1);
        if (!n) missing++;
      }
    } else if (word.length >= 3) {
      let row = find(table, word);
      if (row < 0) row = find(table, word.replace(/(?<=[a-z]{4})(ing|ed|es|s)$/, ''));
      if (row >= 0) rows.add(row);
      else missing++;
    }
  }
  if (rows.size < 3 || missing > rows.size / 2) return null;
  const terms = [];
  const values = new Float64Array(256);
  // Long instructions still contribute in full to the mean. Bound pairwise comparisons.
  for (const row of [...rows].sort((a, b) => table[b + 10] - table[a + 10])) {
    const term = new Int8Array(256);
    if (terms.length < 16) terms.push(term);
    const weight = table[row + 10];
    // Each byte packs five signed coefficients as base-three digits.
    let code;
    for (let i = 0; i < 256; i++) {
      if (!(i % 5)) code = table[row + 11 + i / 5];
      term[i] = code % 3 - 1;
      values[i] += weight * term[i];
      code = Math.floor(code / 3);
    }
  }
  return { values, terms };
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
export function semanticFit(text, previous) {
  let pending;
  return async (asset, steps, otherwise = 'fallback') => {
    if (text.length > 2048 || !positiveEvidence(asset.short_title) || !asset.short_title.trim()
      || ![asset.summary, asset.nl_summary].some((s) => positiveEvidence(s) && s.trim())) return otherwise;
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
    // Strong independent evidence can rescue a paraphrase that only looked like a named task.
    if (otherwise === 'conflict') {
      if (topic > 0.3 && procedure > 0.3
        && prompt.terms.some((a) => subject.terms.filter((b) => similarity(a, b) > 0.4).length >= 2)) return 'fallback';
      return otherwise;
    }
    // Compare both views independently. The middle band preserves the Hub's choice.
    const limit = scriptOf(text) !== scriptOf(details) ? 0.1 : 0.16;
    if (topic < limit && procedure < limit && similarity(subject.values, method.values) > 0.25) {
      if (previous && (!prior || similarity(prior.values, subject.values) >= limit)) return 'fallback';
      // A single translated concept can disappear in the mean of a long symptom description.
      const parts = [...subject.terms, ...method.terms];
      if (prompt.terms.some((a) => parts.some((b) => similarity(a, b) >= 0.25))) return 'fallback';
      return 'conflict';
    }
    if (topic > 0.4 && procedure > 0.2) return 'related';
    return topic > 0.2 && procedure > 0.2 ? 'fallback' : 'weak';
  };
}
