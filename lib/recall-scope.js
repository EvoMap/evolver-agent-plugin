// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { errorNamesOf, isRecallWord } from './recall-signals.js';

const positive = (s) => typeof s === 'string' && !/^\s*(?:\d+\.\s*)?Do not use when\b/i.test(s);
const wordsOf = (s) => s.normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
const identifier = (word) => /^[A-Z][a-zA-Z0-9]{3,}$/.test(word);

function terms(text, codes) {
  const result = new Set();
  for (const word of wordsOf(text)) {
    const key = word.toLowerCase();
    if (isRecallWord(key) || codes.has(key)) result.add(key.replace(/(?<=[a-z]{4})s$/, ''));
  }
  return result;
}

// A lone code in a translation is not a named task. Look for a name
// alongside a phrase, or two independently named targets.
function scopeOf(text) {
  const names = new Set();
  let phrase = false;
  const words = wordsOf(text);
  for (const [i, word] of words.entries()) {
    if (!i) continue;
    const adjacent = [words[i - 1], words[i + 1]]
      .some((s) => s && (isRecallWord(s.toLowerCase()) || /[^\x00-\x7f]/.test(s)));
    if (adjacent && (identifier(word) || /^[A-Z]{3}$/.test(word))) names.add(word.toLowerCase());
    if (/^[a-z0-9]{3,}$/i.test(words[i - 1]) && /^[a-z0-9]+$/i.test(word)
      && isRecallWord(word.toLowerCase())) phrase = true;
  }
  return { names, phrase, words };
}

// Carry a named task only through a repeated phrase, never a shared name alone.
function continuesTask(current, previous) {
  if (!current.names.size || typeof previous !== 'string') return false;
  const prior = scopeOf(previous);
  if (!prior.phrase || prior.names.isDisjointFrom(current.names)) return false;
  const phrases = ({ words, names }) => {
    const keys = new Set();
    for (let i = 2; i < words.length; i++) {
      const group = words.slice(i - 2, i + 1).map((s) => s.toLowerCase());
      if (new Set(group).size === 3 && group.every(isRecallWord) && group.some((s) => names.has(s))) {
        keys.add(group.join(' '));
      }
    }
    return keys;
  };
  return !phrases(current).isDisjointFrom(phrases(prior));
}

function signalsOf(raw, read) {
  const unique = new Map();
  for (const s of raw.filter(positive)) {
    const words = read(s);
    if (words.size) unique.set([...words].sort().join(' '), words);
  }
  return [...unique.values()];
}

// A fallback remains displayable unless a stronger match actually renders.
export function requestFit(text, context) {
  if (context?.trigger !== 'turn_start') return () => 'keep';
  const current = scopeOf(text);
  const { names, phrase } = current;
  const switched = /\bswitch(?:ing)? (?:back )?to\b|chuyển (?:lại )?sang|切换到/iu.test(text);
  const previous = !switched && Array.isArray(context.recent_turns)
    ? context.recent_turns.findLast((message) => message?.role === 'user')?.text : null;
  const diagnostics = new Set(errorNamesOf(text).map((name) => name.toLowerCase()));
  const namedRequest = names.size >= 2 || (names.size > 0 && phrase) || continuesTask(current, previous);

  return (asset, steps) => {
    if (asset.recall?.source === 'local' || asset.recall?.trial === true) return 'keep';
    if (!Array.isArray(asset.signals_match)) return 'keep';
    const conditions = Array.isArray(asset.preconditions) ? asset.preconditions.filter(positive) : [];
    const description = [asset.short_title, asset.nl_summary, asset.summary, ...conditions].filter(positive).join(' ');
    const codes = new Set((text + ' ' + description).match(/\b[A-Z][A-Z0-9]{1,2}\b/g)?.map((s) => s.toLowerCase()));
    const read = (s) => terms(s, codes);
    const request = read(text);
    const details = read(description);
    const signals = signalsOf(asset.signals_match, read);
    const triggers = new Set(signals.flatMap((s) => [...s]));
    const focus = triggers.intersection(details);
    const shared = request.intersection(focus);
    if (shared.size >= 2 || !shared.isDisjointFrom(codes)) return 'supported';
    const overlap = request.intersection(details);
    if (overlap.size >= 2 || !overlap.isDisjointFrom(diagnostics) || !overlap.isDisjointFrom(names)) return 'keep';
    if (typeof previous === 'string' && read(previous).intersection(details).size >= 2) return 'keep';

    // Only corroborated scope can disqualify an otherwise usable strategy.
    // The request detector uses Latin identifiers. Don't veto across incomparable scripts.
    if (signals.length < 2 || [...focus].filter((word) => /^[a-z0-9]+$/.test(word)).length < 2) return 'fallback';
    const title = positive(asset.short_title) ? read(asset.short_title) : new Set();
    if (signals.filter((s) => !s.isDisjointFrom(details)).length < 2
      && !signals.some((s) => s.intersection(title).size >= 2)) return 'keep';
    if (!diagnostics.isDisjointFrom(triggers) || signals.some((s) => s.intersection(request).size >= 2)) return 'keep';
    for (const word of request.intersection(triggers)) {
      if (signals.filter((s) => s.has(word)).length >= 2) return 'keep';
    }

    // An independent application or subtask may bridge two vocabularies.
    if (title.size && title.isDisjointFrom(triggers)) return 'keep';
    if (conditions.some((s) => /^\s*Use when\b/i.test(s) && read(s).isDisjointFrom(triggers))) return 'keep';
    for (const step of steps.filter(positive)) {
      const words = read(step);
      if (words.size >= 4 && words.isDisjointFrom(details) && words.isDisjointFrom(triggers)) return 'keep';
      if (words.intersection(request).size >= 2 || !words.isDisjointFrom(diagnostics)) return 'keep';
      if (wordsOf(step).some((s) => identifier(s) && request.has(s.toLowerCase()))) return 'keep';
    }
    if (overlap.size) return 'fallback';
    const namedTargets = phrase && request.size >= 4 && scopeOf(description).names.intersection(focus).size >= 2;
    return namedRequest || namedTargets || (switched && request.size >= 3) ? 'conflict' : 'fallback';
  };
}
