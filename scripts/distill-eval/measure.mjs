// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

const BOOTSTRAP_ROUNDS = 5000;

/** Where a method stops on the plugin's side: `sendable`, or the field the Proxy would refuse it for. */
export const gateOf = (method) => (method.status === 'sendable' ? 'sendable' : method.field);

export const isSendable = (method) => method.status === 'sendable';

export const latestByKey = (rows, keyOf) => [...new Map(rows.map((row) => [keyOf(row), row])).values()];

export const methodKey = (index, position) => `${index}:${position}`;

export const candidatesOf = (extracted) => extracted.flatMap((row) => (row.methods ?? [])
  .map((method, position) => ({ key: methodKey(row.index, position), index: row.index, method }))
  .filter(({ method }) => isSendable(method)));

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
const NOT_IN_RECORD = '(not in record) ';

function humanOf(labels, sendableKeys) {
  const labeled = labels.filter((label) => typeof label.human_keep === 'boolean' && sendableKeys.has(label.key));
  return labeled.length > 0 ? { labeled: labeled.length, human_kept: labeled.filter((label) => label.human_keep).length } : null;
}

/** One run's funnel: segments answered, methods written, where the plugin stops them, how many carry a check that ran and, once labeled, the person's keeps. */
export function runSummaryOf({ extracted, labels = [] }) {
  const answered = extracted.filter((row) => !row.error);
  const methods = answered.flatMap((row) => row.methods ?? []);
  const sendable = methods.filter(isSendable);
  const steps = sendable.flatMap(({ method }) => method.gene.strategy);
  const sessions = new Set(answered.map((row) => row.session_id)).size;
  return {
    segments: { answered: answered.length, failed: extracted.length - answered.length, producing: answered.filter((row) => (row.methods ?? []).length > 0).length },
    sessions,
    methods: methods.length,
    gates: countBy(methods.map(gateOf)),
    checked: sendable.filter(({ method }) => method.capsule.check !== null).length,
    not_in_record_steps: ratio(steps.filter((step) => step.startsWith(NOT_IN_RECORD)).length, steps.length),
    sendable_per_session: ratio(sendable.length, sessions),
    human: humanOf(labels, new Set(candidatesOf(answered).map(({ key }) => key))),
  };
}

/** Sendable methods per segment of two runs on the same snapshot, compared over the segments both answered. */
export function pairedComparisonOf(left, right) {
  const answered = (run) => new Set(run.extracted.filter((row) => !row.error).map((row) => row.index));
  const leftAnswered = answered(left);
  const shared = [...answered(right)].filter((index) => leftAnswered.has(index)).sort((a, b) => a - b);
  if (shared.length === 0) throw new Error('the runs share no segment both answered; there is nothing to compare');
  const sendablePerSegment = (run) => {
    const counts = countBy(candidatesOf(run.extracted).map(({ index }) => index));
    return shared.map((index) => counts[index] ?? 0);
  };
  const leftSendable = sendablePerSegment(left);
  const rightSendable = sendablePerSegment(right);
  const differences = shared.map((_, position) => rightSendable[position] - leftSendable[position]);
  return {
    segments: shared.length,
    sendable: [leftSendable.reduce((a, b) => a + b, 0), rightSendable.reduce((a, b) => a + b, 0)],
    difference: differences.reduce((a, b) => a + b, 0),
    interval95: pairedInterval(differences),
    segments_better: { left: differences.filter((d) => d < 0).length, right: differences.filter((d) => d > 0).length },
  };
}
