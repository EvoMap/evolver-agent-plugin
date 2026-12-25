// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { lastUserText, localOrTrial, positiveEvidence, requestBody } from './recall-context.js';
import { semanticFit } from './recall-related.js';
import { errorNamesOf, isRecallWord, MAX_RECALL_SIGNALS } from './recall-signals.js';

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

// A lone code in a translation is not a named task.
function scopeOf(text) {
  const names = new Set();
  let phrase = false;
  const words = wordsOf(text);
  for (const [i, word] of words.entries()) {
    if (!i) continue;
    const adjacent = [words[i - 1], words[i + 1]]
      .some((s) => s && (isRecallWord(s.toLowerCase()) || /[^\x00-\x7f]/.test(s)));
    const key = word.toLowerCase();
    if (adjacent && ((identifier(word) && isRecallWord(key)) || /^[A-Z]{3}$/.test(word))) names.add(key);
    if (/^[a-z0-9]{3,}$/i.test(words[i - 1]) && /^[a-z0-9]+$/i.test(word)
      && isRecallWord(key)) phrase = true;
  }
  return { names, phrase, words };
}

// Carry a named task only through a repeated phrase, never a shared name alone.
function continuesTask(current, previous) {
  if (!current.names.size || typeof previous !== 'string') return false;
  const prior = scopeOf(previous);
  if (prior.names.isDisjointFrom(current.names)) return false;
  const phrases = ({ words, names }, size) => {
    const keys = new Set();
    for (let i = size; i <= words.length; i++) {
      const group = words.slice(i - size, i).map((s) => s.toLowerCase());
      if (new Set(group).size !== size || !group.every(isRecallWord)) continue;
      if (size === 3 && !group.some((s) => names.has(s))) continue;
      keys.add(group.join(' '));
    }
    return keys;
  };
  const named = phrases(current, 3).intersection(phrases(prior, 3));
  if (!named.size || prior.phrase) return named.size > 0;
  // Without an identifier phrase, require separate evidence beyond the repeated constraint.
  const used = new Set([...named].flatMap((s) => s.split(' ')));
  const pairs = phrases(current, 2).intersection(phrases(prior, 2));
  return [...pairs].some((pair) => pair.split(' ').every((s) => !used.has(s)));
}

// shortcut: English compound + qualifier estimates specificity, prefer per-result task fit when available.
function compactTask(text, [action, ...words]) {
  if (!action || action.length < 3 || words.length >= MAX_RECALL_SIGNALS
    || !/^[a-z]+(?:\s+[a-z]+)*[.!?]?$/i.test(text.trim())) return false;
  const content = words.filter(isRecallWord);
  if (new Set(content).size < 3 || !isRecallWord(words[0]) || !isRecallWord(words.at(-1))) return false;

  const gap = words.length - content.length;
  if (gap) {
    const start = words.findIndex((s) => !isRecallWord(s));
    if (gap > 2 || /ing$/.test(words[start]) || words.slice(start, start + gap).some(isRecallWord)) return false;
  } else if (!words.some((s) => /(?:ed|ing)$/.test(s))) return false;
  return words.some((s, i) => i && isRecallWord(s) && isRecallWord(words[i - 1])
    && !/(ed|ing)$/.test(words[i - 1]));
}

function signalsOf(raw, read) {
  const unique = new Map();
  for (const s of raw.filter(positiveEvidence)) {
    const words = read(s);
    if (words.size) unique.set([...words].sort().join(' '), words);
  }
  return [...unique.values()];
}

// A common phrase may recur in both title and summary. After restoring
// accents, require a separate subject word from the request as well.
function unaccentedTrigger(tokens, asset) {
  if (!positiveEvidence(asset.short_title) || !/[^\x00-\x7f]/.test(asset.short_title)) return false;
  const plain = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
  const request = ' ' + tokens.join(' ') + ' ';
  const title = ' ' + wordsOf(asset.short_title).join(' ').toLowerCase() + ' ';
  const summary = [asset.nl_summary, asset.summary].filter(positiveEvidence).join(' ');
  const terms = new Set(wordsOf(summary.toLowerCase()));
  const shared = [...terms].map(plain).filter((s) => isRecallWord(s) && tokens.includes(s));
  if (!shared.length) return false;
  return asset.signals_match.filter(positiveEvidence).some((signal) => {
    const words = wordsOf(signal.toLowerCase());
    const accents = new Set(words.filter((word) => word !== plain(word)));
    if (new Set(words).size < 3 || accents.size < 2 || !accents.isSubsetOf(terms)) return false;
    const trigger = ' ' + words.join(' ') + ' ';
    const folded = plain(trigger);
    return title.includes(trigger) && request.includes(folded)
      && shared.some((word) => !folded.includes(' ' + word + ' '));
  });
}

// Do not fold case or punctuation in authored conditions, e.g. ls -A and ls -a.
const exact = (s) => s.trim().normalize('NFC');
const hasPhrase = (s) => /\p{L}\s+\p{L}|\p{Script=Han}{4}/u.test(s);

// The authoring contract puts both kinds of use case in preconditions.
function useCase(line) {
  const match = typeof line === 'string' && /^\s*(?:\d+\.\s*)?(?:Do not use when|Use when)\s*[:：](.+)$/isu.exec(line);
  return match ? exact(match[1]) : null;
}

function declares(asset, request, positive) {
  return Array.isArray(asset.preconditions) && asset.preconditions.some((line) =>
    positiveEvidence(line) === positive && useCase(line) === request);
}

// Two methods can share a subject but promise different outcomes.
export function preferNamedMethod(candidates, text, context) {
  if (candidates.length < 2 || context?.trigger !== 'turn_start' || lastUserText(context)
    || candidates.some(localOrTrial)) return candidates;
  const clean = (s) => requestBody(exact(s).toLowerCase());
  const request = clean(text);
  if (!hasPhrase(request)) return candidates;
  const named = (asset) => positiveEvidence(asset.short_title) && clean(asset.short_title) === request
    && Array.isArray(asset.signals_match) && asset.signals_match.some((s) => positiveEvidence(s) && clean(s) === request);
  // A declaration can break a tie on the same subject, never override a different title.
  const task = exact(text);
  const stated = (asset) => {
    if (!positiveEvidence(asset.short_title) || asset.short_title !== candidates[0].short_title
      || !Array.isArray(asset.signals_match)) return false;
    const goal = Array.isArray(asset.claims) && asset.claims.some((claim) => claim?.kind === 'behavioral'
      && positiveEvidence(claim.predicate) && exact(claim.predicate) === task);
    if ((!goal && !declares(asset, task, true)) || declares(asset, task, false)) return false;
    const title = clean(asset.short_title);
    return asset.signals_match.filter(positiveEvidence).map(clean)
      .some((cue) => hasPhrase(cue) && request.includes(cue) && title.includes(cue));
  };
  const direct = candidates.findIndex(named);
  const index = direct < 0 ? candidates.findIndex(stated) : direct;
  if (index <= 0) return candidates;
  return [candidates[index], ...candidates.slice(0, index), ...candidates.slice(index + 1)];
}

// A fallback remains displayable unless a stronger match actually renders.
export function requestFit(text, context, comparisons) {
  if (context?.trigger !== 'turn_start') return () => 'keep';
  const task = exact(text);
  const current = scopeOf(text);
  const { names, phrase } = current;
  const switched = /\bswitch(?:ing)? (?:back )?to\b|chuyển (?:lại )?sang|切换到/iu.test(text);
  const previous = switched ? null : lastUserText(context);
  const diagnostics = new Set(errorNamesOf(text).map((name) => name.toLowerCase()));
  const tokens = current.words.map((s) => s.toLowerCase());
  const compact = compactTask(text, tokens);
  const compare = semanticFit(text, previous, { comparisons });
  // Only drop a possible command verb to rescue a rejected paraphrase. It can also be an identifier.
  const compareObject = compact && semanticFit(tokens.slice(1).join(' '), previous, { compact: true });
  // A product mentioned later in a symptom report may just be the environment.
  const mixed = tokens.some((s) => /[^\x00-\x7f]/.test(s));
  // A Latin identifier in one clause cannot establish the scope of a separate, untranslated request.
  const untranslated = mixed && text.split(/[，,。.!?！？;；\n]/u)
    .some((clause) => /^\s*\p{Script=Han}{2,}\s*$/u.test(clause));
  const namedRequest = (phrase && names.size > 0 && (mixed || names.has(tokens[1])
    || current.words.some((s) => /^[A-Z]{3}$/.test(s) && names.has(s.toLowerCase()))))
    || (mixed && names.size >= 2 && tokens.some((s) => /^[a-z]+$/.test(s) && isRecallWord(s) && !names.has(s)))
    || continuesTask(current, previous);

  return (asset, steps) => {
    if (localOrTrial(asset)) return 'keep';
    // A quoted or negated mention of an exclusion is not the entire request.
    if (task && declares(asset, task, false) && !declares(asset, task, true)) return 'conflict';
    if (!Array.isArray(asset.signals_match)) return 'keep';
    const conditions = Array.isArray(asset.preconditions) ? asset.preconditions.filter(positiveEvidence) : [];
    const description = [asset.short_title, asset.nl_summary, asset.summary, ...conditions].filter(positiveEvidence).join(' ');
    const codes = new Set((text + ' ' + description).match(/\b[A-Z][A-Z0-9]{1,2}\b/g)?.map((s) => s.toLowerCase()));
    const read = (s) => terms(s, codes);
    const request = read(text);
    const details = read(description);
    const signals = signalsOf(asset.signals_match, read);
    const triggers = new Set(signals.flatMap((s) => [...s]));
    const focus = triggers.intersection(details);
    const shared = request.intersection(focus);
    if (shared.size >= 2 || !shared.isDisjointFrom(codes)) return 'supported';
    if (unaccentedTrigger(tokens, asset)) return 'supported';
    const overlap = request.intersection(details);
    if (overlap.size >= 2 || !overlap.isDisjointFrom(diagnostics) || !overlap.isDisjointFrom(names)) return 'keep';
    if (typeof previous === 'string' && read(previous).intersection(details).size >= 2) return 'keep';
    if (compact && signals.some((s) => s.size === 1 && !s.isDisjointFrom(request))) return 'keep';

    // Only corroborated scope can disqualify an otherwise usable strategy.
    if (signals.length < 2) return 'fallback';
    // A short follow-up or a separate use case can fall outside the vocabulary of the method.
    const uncertain = () => {
      if (conditions.length && (!comparisons || previous)) return 'fallback';
      if (request.size < 3 && !/\p{Script=Han}/u.test(text)) {
        if (previous) return 'fallback';
        // Short accented syllables may carry a request without producing long Hub signals.
        const short = new Set(tokens.filter((s) => s.length === 3 && /\p{M}/u.test(s.normalize('NFD'))));
        if (short.size < 3 && (tokens.length > 4 || request.size < 2)) return 'fallback';
      }
      if (!conditions.length) {
        // A multiword trigger may be present in the description even if the lexicon misses a word.
        const triggerPair = comparisons && signals.filter((s) => s.size >= 2 && s.isSubsetOf(details)).length >= 2;
        return compare(asset, steps, { triggerPair });
      }
      // A use case can repeat the summary. Compare it with alternatives,
      // but a semantic mismatch alone cannot invalidate declared applicability.
      const uses = conditions.map(useCase);
      if (!uses.every(Boolean)) return 'fallback';
      return compare(asset, steps, { uses }).then(() => 'fallback');
    };
    if (untranslated || [...focus].filter((word) => /^[a-z0-9]+$/.test(word)).length < 2) return uncertain();
    const title = positiveEvidence(asset.short_title) ? read(asset.short_title) : new Set();
    if (signals.filter((s) => !s.isDisjointFrom(details)).length < 2
      && !signals.some((s) => s.intersection(title).size >= 2)) return 'keep';
    if (!diagnostics.isDisjointFrom(triggers) || signals.some((s) => s.intersection(request).size >= 2)) return 'keep';
    for (const word of request.intersection(triggers)) {
      if (signals.filter((s) => s.has(word)).length >= 2) return 'keep';
    }

    // An independent application or subtask may bridge two vocabularies.
    if (title.size && title.isDisjointFrom(triggers)) return 'keep';
    if (conditions.some((s) => /^\s*Use when\b/i.test(s) && read(s).isDisjointFrom(triggers))) return 'keep';
    for (const step of steps.filter(positiveEvidence)) {
      const words = read(step);
      if (compact && [...request].some((s) => s.endsWith('ing') && words.has(s.slice(0, -3)))) return 'keep';
      if (words.size >= 4 && words.isDisjointFrom(details) && words.isDisjointFrom(triggers)) return 'keep';
      if (words.intersection(request).size >= 2 || !words.isDisjointFrom(diagnostics)) return 'keep';
      if (wordsOf(step).some((s) => identifier(s) && request.has(s.toLowerCase()))) return 'keep';
    }
    // A leading action and a plural noun can share a stem without sharing an object.
    if (overlap.size && (!compact || !overlap.has(tokens[0])
      || wordsOf(description).some((s) => s.toLowerCase() === tokens[0]))) {
      if (!previous && !conditions.length && overlap.has(tokens[0])) return compare(asset, steps, { operationOverlap: true });
      return 'fallback';
    }
    const namedTargets = phrase && request.size >= 4 && scopeOf(description).names.intersection(focus).size >= 2;
    if (switched && request.size >= 3) return 'conflict';
    if (compact) return compareObject(asset, steps, { otherwise: 'conflict' });
    if (namedRequest || namedTargets) return compare(asset, steps, { otherwise: 'conflict' });
    return uncertain();
  };
}
