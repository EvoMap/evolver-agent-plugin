// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { checkIdentityOf, coversCheck, verdictOf } from '../checks.js';
import { isCutCommand } from './work-turn.js';

// Whether a session's accumulated work is worth a model call, decided without one. Everyday chat never reaches here
// (it leaves no work turn); a few routine edits stay below the threshold until enough work piles up or an error gets
// fixed.

export const MIN_WORK_TURNS = 3;

export const GATE_REASONS = Object.freeze({
  NO_CHECK: 'no_check',
  LAST_TURN_UNCHECKED: 'last_turn_unchecked',
  LAST_CHECK_FAILED: 'last_check_failed',
  LAST_CHECK_UNKNOWN: 'last_check_unknown',
  TOO_LITTLE_WORK: 'too_little_work',
});

// `verified` work is distilled with its check trace, which the Proxy may verify and publish. `experiential` work proved
// nothing by a check, but no check left it broken either: it is distilled with no trace, so it stays a local draft
// that only later reuse can promote.
export const GATE_TIERS = Object.freeze({ VERIFIED: 'verified', EXPERIENTIAL: 'experiential' });

const UNPROVEN = new Set([GATE_REASONS.NO_CHECK, GATE_REASONS.LAST_TURN_UNCHECKED, GATE_REASONS.LAST_CHECK_UNKNOWN]);

const stepsIn = (turns) => turns.flatMap((turn) => turn.steps);

// A check cut to the length a work turn keeps proves nothing, whatever verdict a range kept under older rules gave it:
// the gate reads it as the distillation sends it.
const verdictIn = (step) => (isCutCommand(step.command) ? 'unknown' : verdictOf(step));

/**
 * The checks of `turns` that failed, then saw files edited, then passed under a run that covers them (`closed`, each a
 * closed error episode, by the check's identity: output trimming and redirects removed), those that passed again with
 * no edit between (`unfixed`: no error the session fixed), and those still failing (`open`).
 */
export function errorEpisodesOf(turns) {
  const failing = new Map();
  const closed = [];
  const unfixed = [];
  for (const step of stepsIn(turns)) {
    if (step.kind === 'edit') {
      for (const failure of failing.values()) failure.edited = true;
      continue;
    }
    if (step.kind !== 'check') continue;
    const identity = checkIdentityOf(step.command);
    const verdict = verdictIn(step);
    if (verdict === 'failed' && !failing.has(identity)) failing.set(identity, { edited: false });
    if (verdict !== 'passed') continue;
    for (const [failed, { edited }] of failing) {
      if (!coversCheck(step.command, failed)) continue;
      (edited ? closed : unfixed).push(failed);
      failing.delete(failed);
    }
  }
  return { closed, unfixed, open: [...failing.keys()] };
}

const lastCheckOf = (turn) => turn?.steps.findLast((step) => step.kind === 'check');

function evidenceProblemOf(turns) {
  if (!stepsIn(turns).some((step) => step.kind === 'check' && verdictIn(step) !== 'unknown')) return GATE_REASONS.NO_CHECK;
  const last = lastCheckOf(turns.at(-1));
  if (!last) return GATE_REASONS.LAST_TURN_UNCHECKED;
  const verdict = verdictIn(last);
  if (verdict === 'failed') return GATE_REASONS.LAST_CHECK_FAILED;
  return verdict === 'unknown' ? GATE_REASONS.LAST_CHECK_UNKNOWN : null;
}

/**
 * The verdict on a session's work turns. `passed` in the `verified` tier when they hold at least MIN_WORK_TURNS turns or
 * one closed error episode, at least one check, and the last work turn's last check passed; in the `experiential` tier
 * when they hold enough turns, every check that failed was fixed by an edit and only the evidence of the end is missing;
 * else `reason`. A distillation the person asks for (`needsAmount: false`) waives the amount down to one work turn,
 * never the evidence of a verified one.
 */
export function gateOf(turns, { needsAmount = true } = {}) {
  const { closed, unfixed, open } = errorEpisodesOf(turns);
  const facts = { workTurns: turns.length, episodes: closed.length };
  const enough = !needsAmount || facts.workTurns >= MIN_WORK_TURNS || facts.episodes > 0;
  const problem = evidenceProblemOf(turns);
  if (!problem) return enough
    ? { ...facts, passed: true, tier: GATE_TIERS.VERIFIED, reason: null }
    : { ...facts, passed: false, reason: GATE_REASONS.TOO_LITTLE_WORK };
  const experienceTurns = needsAmount ? MIN_WORK_TURNS : 1;
  if (UNPROVEN.has(problem) && open.length === 0 && unfixed.length === 0 && facts.workTurns >= experienceTurns) {
    return { ...facts, passed: true, tier: GATE_TIERS.EXPERIENTIAL, reason: problem };
  }
  return { ...facts, passed: false, reason: problem };
}

/** Whether `turns` end on a fixed error that has not failed again: an error episode is due once the session is quiet. */
export function isEpisodeReady(turns) {
  const { closed, open } = errorEpisodesOf(turns);
  return closed.length > 0 && !closed.some((identity) => open.includes(identity)) && gateOf(turns).tier === GATE_TIERS.VERIFIED;
}

const GATE_DETAILS = {
  [GATE_REASONS.NO_CHECK]: () => 'no test, build, lint or type-check ran',
  [GATE_REASONS.LAST_TURN_UNCHECKED]: () => 'the last work turn ran no check',
  [GATE_REASONS.LAST_CHECK_FAILED]: () => 'the last check failed',
  [GATE_REASONS.LAST_CHECK_UNKNOWN]: () => 'the last check\'s result is unknown',
  [GATE_REASONS.TOO_LITTLE_WORK]: ({ workTurns }) => `${workTurns} of ${MIN_WORK_TURNS} work turns and no fixed error`,
};

/** The gate's verdict in a few words, for the person. */
export const gateDetailOf = (gate) => GATE_DETAILS[gate.reason]?.(gate) ?? String(gate.reason);
