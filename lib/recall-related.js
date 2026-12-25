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
  return distinctiveWords(text);
}

function distinctiveWords(text) {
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

// Only treat a leading word as an operation in a compact, fully represented request.
// A symptom, code fragment or mixed-language preamble may start with the same word.
function requestedObject(table, text, prompt) {
  const match = /^(\p{L}+)[ \t]+(\p{L}+(?:[ \t]+\p{L}+)*)[.!?。！？]?$/u.exec(text.trim());
  if (!match) return null;
  const [, verb, rest] = match;
  if (scriptOf(verb) !== scriptOf(rest)) return null;
  // A missing qualifier can leave both the action and object intact.
  if (!prompt && /^[A-Za-z][a-z]{3,}$/.test(verb) && /^[a-z]{4,}(?:[ \t]+[a-z]{4,})+$/.test(rest)) {
    const parts = [verb.toLowerCase(), ...rest.split(/\s+/)];
    const missing = parts.filter((part) => find(table, part) < 0);
    const [gap] = missing;
    if (missing.length === 1 && gap !== parts[0] && gap !== parts.at(-1) && /(?:ing|ed)$/.test(gap)) {
      const target = vector(table, parts.filter((part) => part !== gap).join(' '), 2);
      if (target?.covered) return { unknownTerm: gap, target, modifier: true };
    }
  }
  if (!distinctiveWords(text)) return null;
  const action = vector(table, verb, 1);
  const words = rest.toLowerCase().split(/\s+/u);
  // An unknown product or a guessed stem cannot establish the object on its own.
  const partial = !prompt && !action && /^[A-Za-z][a-z]{2,}$/.test(verb)
    && words.every((word) => /^[a-z]+$/.test(word) && find(table, word) >= 0);
  if (!partial && !action?.covered) return null;
  const target = vector(table, rest, partial ? 1 : 2);
  if (!target?.covered || target.terms.length !== words.length) return null;
  if (partial) return { unknownTerm: verb.toLowerCase(), target };
  // For a fully covered compound, the first qualifier can match only the environment.
  const purpose = /^[a-z]+(?:[ \t]+[a-z]+){2,}$/.test(rest) && words.every((word) => find(table, word) >= 0)
    && vector(table, words.slice(1).join(' '), 2);
  return { action: action.terms[0], target, purpose };
}

function operationOnly(table, request, labels, objects, method, translated) {
  const { action, target } = request;
  let shared = false;
  for (const { lead } of labels) {
    if (!lead) continue;
    const words = vector(table, lead, 1)?.terms ?? [];
    if (matchesTerm(action, words, translated ? 0.5 : 0.35)) shared = true;
    // A noun-led title can carry the object in its very first word.
    else if (words.some((word) => matchesTerm(word, target.terms, 0.2))) return false;
  }
  return shared && [objects, method].every((view) => view.completeTerms
    && similarity(target.values, view.values) < 0.2
    && !target.terms.some((term) => matchesTerm(term, view.completeTerms, 0.2)));
}

// Only compare like scripts. A more literal translation must not win on language alone.
export function betterEvidence(next, prior) {
  // Shared subject matter is not evidence of which operation remains to be done.
  if (!next || !prior || next.script !== prior.script) return false;
  const shared = similarity(next.targets, prior.targets);
  if (!Number.isFinite(shared) || shared >= 0.4) return false;
  // With only one measured trigger, related procedures may solve different problems on the same object.
  if (!next.measuredPair || !prior.measuredPair) {
    const overlap = Math.max(shared, similarity(next.subject, prior.subject), similarity(next.method, prior.method));
    if (!(overlap < 0.2)) return false;
  }
  const ahead = (gap) => next.object > prior.object + gap && next.procedure > prior.procedure + gap
    && next.triggers > prior.triggers + gap;
  if (ahead(0.1) && next.object > 0.25 && next.procedure > 0.2 && next.triggers > 0.25) return true;
  // Distinct targets can also be separated by a request word that matches the
  // whole purpose, provided the object, triggers and steps all agree on the winner.
  if (shared >= 0.2) return false;
  if (ahead(0) && next.topic > 0.25 && next.focus >= 0.25 && prior.focus < 0.2) return true;
  // A term independently supported by the description, object and procedure can
  // distinguish closer candidates, including two translations.
  return ahead(0.05) && next.anchored(0.3) && !prior.anchored(0.2);
}

// Script and diacritics can justify extra caution, never a veto.
function scriptOf(s) {
  if (/\p{Script=Han}/u.test(s)) return 'han';
  return /\p{M}/u.test(s.normalize('NFD')) ? 'accented' : 'plain';
}

// Only reject a partial request when both views are complete and neither supports the target.
function partialConflict(target, subject, method, limit = 0.125) {
  if (!target || !subject.completeTerms || !method.completeTerms || subject.incomplete || method.incomplete
    || similarity(subject.values, method.values) < 0.25) return false;
  return [subject, method].every((view) => similarity(target.values, view.values) < 0.1
    && !target.terms.some((term) => matchesTerm(term, view.completeTerms, limit)));
}

// Compare the request with the weakest agreement between the method's own descriptions.
function outsideConsensus(table, prompt, asset, subject, method, individualSteps) {
  const summary = [asset.summary, asset.nl_summary].filter(positiveEvidence).join(' ');
  const views = [subject, method, vector(table, asset.short_title, 2), vector(table, summary, 2)];
  if (views.some((v) => !v?.completeTerms || v.incomplete)) return false;
  const strongest = Math.max(0, ...views.map((v) => similarity(prompt.values, v.values)));
  if (views.some((v) => matchesTerm(v.values, prompt.terms, 0.2))) return false;
  const cutoff = individualSteps ? 0.3 : 0.4;
  if ([subject, method].some((v) => prompt.terms.some((t) => matchesTerm(t, v.completeTerms, cutoff)))) return false;
  const agree = views.every((a, i) => views.slice(i + 1).every((b) => similarity(a.values, b.values) > 2 * strongest));
  if (!agree) return false;
  // A symptom can match one instruction even when the rest describe a different operation.
  return !individualSteps || [...asset.signals_match, ...individualSteps].filter(positiveEvidence).every((line) => {
    const cue = vector(table, line, 1);
    return cue && similarity(prompt.values, cue.values) < 0.2 && !matchesTerm(cue.values, prompt.terms, 0.2);
  });
}

// No global prompt cache. Only ambiguous remote matches load the table, once per process.
export function semanticFit(text, previous, { compact = false, comparisons } = {}) {
  let pending;
  return async (asset, steps, { otherwise = 'fallback', operationOverlap = false, uses, triggerPair } = {}) => {
    if (text.length > 2048 || ![asset.summary, asset.nl_summary].some((s) => positiveEvidence(s) && s.trim())) return otherwise;
    pending ??= import('./recall-lexicon.js').then(({ default: table }) => {
      const prompt = vector(table, text);
      return {
        table, prompt, request: !previous && !compact && requestedObject(table, text, prompt),
        prior: typeof previous === 'string' && vector(table, previous),
      };
    }, () => null);
    const data = await pending;
    if (!data) return otherwise;
    if (!data.prompt && (!data.request?.unknownTerm || operationOverlap || otherwise === 'conflict')) return otherwise;
    const { table, prompt, prior, request } = data;
    const details = [asset.short_title, asset.nl_summary, asset.summary, ...asset.signals_match]
      .filter(positiveEvidence).join(' ');
    const subject = vector(table, details);
    const method = vector(table, steps.filter(positiveEvidence).join(' '));
    if (!subject || !method) return otherwise;
    const titled = positiveEvidence(asset.short_title) && asset.short_title.trim();
    if (uses) {
      if (!titled || !prompt) return otherwise;
      const scoped = uses.every((s) => {
        const cue = vector(table, s, 2);
        return cue && similarity(cue.values, subject.values) > 0.4 && similarity(cue.values, method.values) > 0.25;
      });
      if (!scoped) return otherwise;
    }
    if (!prompt) {
      const { unknownTerm, target, modifier } = request;
      if (!titled || scriptOf(details) !== 'plain' || [details, ...steps].join(' ').toLowerCase().includes(unknownTerm)
        || !partialConflict(target, subject, method, modifier ? 0.2 : 0.125)) return otherwise;
      // With a missing modifier, an individual clause can still explain the intended use.
      if (modifier) {
        const lines = [asset.short_title, asset.summary, asset.nl_summary, ...asset.signals_match, ...steps];
        for (const line of lines.filter(positiveEvidence)) {
          const cue = vector(table, line, 1);
          if (!cue || !(similarity(target.values, cue.values) < 0.16) || matchesTerm(cue.values, target.terms, 0.125)) return otherwise;
        }
      }
      return signalScores(table, target, asset.signals_match, titled).filter(Number.isFinite).length >= 2 ? 'conflict' : otherwise;
    }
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
    // With no prior turn, one incidental hit can raise just one view above the cutoff.
    const isolatedHit = titled && !previous && split && (topic + procedure) / 2 < limit;
    const marginal = !previous && topic < 0.2 && procedure < 0.25;
    let cachedScores;
    const cues = () => cachedScores ??= signalScores(table, prompt, asset.signals_match, titled);
    const detailed = !compact && !translated && !operationOverlap && !uses && topic < limit
      && prompt.dense && detailedRequest(text, prompt);
    if (titled && !previous && (request || detailed || (comparisons && !operationOverlap))) {
      const scores = cues().filter(Number.isFinite);
      // A partially represented set of triggers is useful only for ranking.
      const measuredPair = scores.length >= 2;
      if (measuredPair || (triggerPair && scores.length === 1)) {
        const command = request && !operationOverlap && !translated && prompt.covered;
        if (measuredPair && (command || detailed)
          && outsideConsensus(table, prompt, asset, subject, method, command ? null : steps)) return 'conflict';
        if (measuredPair && command) {
          if (partialConflict(request.purpose, subject, method)
            && [subject, method].every((v) => similarity(request.target.values, v.values) < 0.2
              && !request.target.terms.some((term) => matchesTerm(term, v.completeTerms, 0.5)))) return 'conflict';
        }
        // Keep unsegmented descriptions intact. A trigger can independently name the target.
        const labels = [asset.short_title, asset.summary, asset.nl_summary].filter(positiveEvidence)
          .map((s) => /^\s*(?<lead>\p{L}+)\s+(?<rest>.+)$/u.exec(s)?.groups ?? { rest: s });
        const targets = [...labels.map(({ rest }) => rest), ...asset.signals_match.filter(positiveEvidence)];
        const objects = vector(table, targets.join(' '));
        if (measuredPair && objects && request && operationOnly(table, request, labels, objects, method, translated)) return 'conflict';
        if (objects && comparisons && !operationOverlap) {
          const [first, second] = scores.sort((a, b) => b - a);
          comparisons.set(asset, {
            measuredPair, method: method.values, subject: subject.values,
            script: scriptOf(details), targets: objects.values, object: similarity(prompt.values, objects.values),
            topic, focus: subject.completeTerms && method.completeTerms
              ? Math.max(...prompt.terms.map((term) => similarity(term, subject.values))) : NaN,
            procedure, triggers: measuredPair ? (first + second) / 2 : first,
            anchored: (limit) => prompt.terms.some((term) =>
              [subject, objects, method].every((v) => matchesTerm(term, v.terms, limit))),
          });
        }
      }
    }
    if (operationOverlap) return otherwise;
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
