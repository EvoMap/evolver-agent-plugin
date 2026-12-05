// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

export const COARSE_SAMPLES = 3;
const MIN_QUOTE_CHARS = 8;
const BOOTSTRAP_ROUNDS = 5000;

// Models re-type quotes with other whitespace, quoting and markdown emphasis, and the record writes a line break as ↵;
// none of that makes a quote less verbatim.
const comparable = (text) => String(text).replace(/[\s↵`"'“”*]/g, '').toLowerCase();

/** Whether every quote is copied from the text of one record line; a quote spliced across lines is not. */
export function isVerbatim(quotes, recordTexts) {
  const lines = recordTexts.map(comparable);
  return Array.isArray(quotes) && quotes.length > 0 && quotes.every((quote) => {
    const wanted = comparable(quote);
    return wanted.length >= MIN_QUOTE_CHARS && lines.some((line) => line.includes(wanted));
  });
}

export function gateOf(point) {
  if (point.scope === 'project_bound') return 'project_bound';
  return point.evidence_ok ? 'candidate' : 'not_verbatim';
}

export const isCoarseDropped = (votes) => votes.filter((vote) => vote === true).length * 2 > COARSE_SAMPLES;

const SCORES = ['transferable', 'novel', 'actionable', 'correct'];

export const isVerdict = (verdict) => SCORES.every((score) => [0, 1, 2].includes(verdict?.[score]))
  && typeof verdict.leak === 'boolean' && typeof verdict.boilerplate === 'boolean';

/** Whether a judged row holds a full judgment: a valid verdict and a yes or no from every coverage sample. */
export const isJudged = (row) => isVerdict(row?.verdict) && Array.isArray(row.votes)
  && row.votes.length === COARSE_SAMPLES && row.votes.every((vote) => typeof vote === 'boolean');

// A judge's own `keep` can disagree with its scores; the rule its prompt states decides.
const meetsKeepRule = (verdict) => verdict.transferable === 2 && verdict.novel >= 1 && verdict.actionable >= 1
  && verdict.correct === 2 && !verdict.leak && !verdict.boilerplate;

export const isKept = (judged) => isJudged(judged) && !isCoarseDropped(judged.votes) && meetsKeepRule(judged.verdict);

export const latestByKey = (rows, keyOf) => [...new Map(rows.map((row) => [keyOf(row), row])).values()];

export const pointKey = (index, position) => `${index}:${position}`;

export const candidatesOf = (extracted) => extracted.flatMap((row) => (row.points ?? [])
  .map((point, position) => ({ key: pointKey(row.index, position), index: row.index, point }))
  .filter(({ point }) => gateOf(point) === 'candidate'));

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** The 95% interval of the summed per-segment difference, resampled with a fixed seed so a report reproduces. */
export function pairedInterval(differences, seed = 1) {
  if (differences.length === 0) return [0, 0];
  const random = seededRandom(seed);
  const sums = Array.from({ length: BOOTSTRAP_ROUNDS }, () => differences.reduce((sum) => sum + differences[Math.floor(random() * differences.length)], 0));
  sums.sort((left, right) => left - right);
  return [sums[Math.floor(BOOTSTRAP_ROUNDS * 0.025)], sums[Math.floor(BOOTSTRAP_ROUNDS * 0.975)]];
}

const countBy = (values) => values.reduce((counts, value) => ({ ...counts, [value]: (counts[value] ?? 0) + 1 }), {});
const ratio = (part, whole) => (whole > 0 ? Number((part / whole).toFixed(3)) : null);
const mean = (rows, score) => (rows.length > 0 ? Number((rows.reduce((sum, row) => sum + row.verdict[score], 0) / rows.length).toFixed(2)) : null);

function humanAgreementOf(labels, judgedByKey) {
  const labeled = labels.filter((label) => typeof label.human_keep === 'boolean' && judgedByKey.has(label.key));
  if (labeled.length === 0) return null;
  const keptByJudge = labeled.filter((label) => isKept(judgedByKey.get(label.key)));
  return {
    labeled: labeled.length,
    agree: labeled.filter((label) => label.human_keep === isKept(judgedByKey.get(label.key))).length,
    judge_precision: ratio(keptByJudge.filter((label) => label.human_keep).length, keptByJudge.length),
    human_kept: labeled.filter((label) => label.human_keep).length,
  };
}

function duplicatesOf(duplicates, keptKeys) {
  const current = duplicates && JSON.stringify([...duplicates.kept_keys].sort()) === JSON.stringify([...keptKeys].sort());
  if (!current) return null;
  const extra = duplicates.groups.reduce((sum, group) => sum + group.length - 1, 0);
  return { groups: duplicates.groups.length, duplicates: extra, rate: ratio(extra, keptKeys.length) };
}

/** One run's funnel: segments answered, gates, coarse filter, blind judge, duplicates and, once labeled, the person's agreement. */
export function runSummaryOf({ extracted, judged, duplicates = null, labels = [] }) {
  const answered = extracted.filter((row) => !row.error);
  const points = answered.flatMap((row) => row.points ?? []);
  const judgedByKey = new Map(judged.filter(isJudged).map((row) => [row.key, row]));
  const scored = [...judgedByKey.values()];
  const passed = scored.filter((row) => !isCoarseDropped(row.votes));
  const kept = passed.filter((row) => meetsKeepRule(row.verdict));
  return {
    segments: { answered: answered.length, failed: extracted.length - answered.length, producing: answered.filter((row) => (row.points ?? []).length > 0).length },
    sessions: new Set(answered.map((row) => row.session_id)).size,
    points: points.length,
    gates: countBy(points.map(gateOf)),
    judged: scored.length,
    coarse_dropped: scored.length - passed.length,
    kept: kept.length,
    retention: ratio(kept.length, passed.length),
    kept_per_session: ratio(kept.length, new Set(answered.map((row) => row.session_id)).size),
    scores: { transferable: mean(passed, 'transferable'), novel: mean(passed, 'novel'), actionable: mean(passed, 'actionable'), correct: mean(passed, 'correct') },
    flags: { leak: passed.filter((row) => row.verdict.leak).length, boilerplate: passed.filter((row) => row.verdict.boilerplate).length, not_correct: passed.filter((row) => row.verdict.correct < 2).length },
    coarse_vs_judge: {
      dropped_but_judge_kept: scored.filter((row) => isCoarseDropped(row.votes) && meetsKeepRule(row.verdict)).length,
      passed_but_not_novel: passed.filter((row) => row.verdict.novel === 0).length,
    },
    duplicates: duplicatesOf(duplicates, kept.map((row) => row.key)),
    human: humanAgreementOf(labels, judgedByKey),
  };
}

/** Kept points per segment of two runs on the same snapshot, compared over the segments both answered. */
export function pairedComparisonOf(left, right) {
  const answered = (run) => new Set(run.extracted.filter((row) => !row.error).map((row) => row.index));
  const leftAnswered = answered(left);
  const shared = [...answered(right)].filter((index) => leftAnswered.has(index)).sort((a, b) => a - b);
  if (shared.length === 0) throw new Error('the runs share no segment both answered; there is nothing to compare');
  const keptPerSegment = (run) => {
    const counts = countBy(run.judged.filter(isKept).map((row) => row.index));
    return shared.map((index) => counts[index] ?? 0);
  };
  const leftKept = keptPerSegment(left);
  const rightKept = keptPerSegment(right);
  const differences = shared.map((_, position) => rightKept[position] - leftKept[position]);
  return {
    segments: shared.length,
    kept: [leftKept.reduce((a, b) => a + b, 0), rightKept.reduce((a, b) => a + b, 0)],
    difference: differences.reduce((a, b) => a + b, 0),
    interval95: pairedInterval(differences),
    segments_better: { left: differences.filter((d) => d < 0).length, right: differences.filter((d) => d > 0).length },
  };
}
