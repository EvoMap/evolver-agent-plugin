// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { checkIdentityOf, coversCheck, verdictOf } from '../checks.js';
import { probeReceiptOf, pytestProbeModeOf, verificationExitOf } from '../verification.js';
import { isCutCommand } from './work-turn.js';

// Whether a session's accumulated work is worth a model call, decided without one. Everyday chat never reaches here
// (it leaves no work turn); a few routine edits stay below the threshold until enough work piles up or an error gets
// fixed.

export const MIN_WORK_TURNS = 3;

// A correction episode is the other way work gets fixed: the person said a turn was wrong (its `correction`), a later
// work turn redid it, and that later turn was then accepted by the person (`accepted`) or ended on a passing check,
// without being corrected itself. It is the agent's error the session fixed, the same as a check that failed, saw
// edits and passed, and it lets work with no test (analysis, operations, a browser, a database) reach the gate.

export const GATE_REASONS = Object.freeze({
  LAST_CHECK_FAILED: 'last_check_failed',
  LAST_CHECK_UNKNOWN: 'last_check_unknown',
  PROBES_UNVERIFIED: 'probes_unverified',
  TOO_LITTLE_WORK: 'too_little_work',
});

// `verified` work is distilled with its check trace, which the Proxy may verify and publish. `experiential` work ended
// on no passing check, and on no failing one either: it is distilled with no trace, so it stays a local draft that
// only later reuse can promote.
export const GATE_TIERS = Object.freeze({ VERIFIED: 'verified', EXPERIENTIAL: 'experiential' });

const stepsIn = (turns) => turns.flatMap((turn) => turn.steps);

// A check cut to the length a work turn keeps proves nothing, whatever verdict a range kept under older rules gave it:
// the gate reads it as the distillation sends it.
const verdictIn = (step) => (isCutCommand(step.command) ? 'unknown' : verdictOf(step));
const ordinaryCheck = step => step.kind === 'check' && !pytestProbeModeOf(step.command);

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
    if (!ordinaryCheck(step)) continue;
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

const lastCheckOf = (turn) => turn?.steps.findLast(ordinaryCheck);

/**
 * The corrected turns of `turns` whose correction a later work turn closed: one the person accepted, or one that ended
 * on a passing check, and that was not corrected in turn. `open` holds corrections no later turn closed yet.
 */
export function correctionEpisodesOf(turns) {
  const closed = [];
  const open = [];
  turns.forEach((turn, index) => {
    if (!turn.correction) return;
    const fix = turns.slice(index + 1).find((later) => !later.correction
      && (later.accepted === true || verdictInOrNull(lastCheckOf(later)) === 'passed'));
    (fix ? closed : open).push({ corrected: turn.turn, fixedBy: fix?.turn ?? null, by: fix ? (fix.accepted === true ? 'accepted' : 'check') : null });
  });
  return { closed, open };
}

function verdictInOrNull(step) {
  return step ? verdictIn(step) : null;
}

const ENDS = {
  passed: { tier: GATE_TIERS.VERIFIED, reason: null },
  failed: { tier: null, reason: GATE_REASONS.LAST_CHECK_FAILED },
  unknown: { tier: GATE_TIERS.EXPERIENTIAL, reason: GATE_REASONS.LAST_CHECK_UNKNOWN },
};
const UNCHECKED_END = { tier: GATE_TIERS.EXPERIENTIAL, reason: null };

const endOf = (turns) => {
  const last = lastCheckOf(turns.at(-1));
  return last ? ENDS[verdictIn(last)] : UNCHECKED_END;
};

const isUnsettled = ({ open, unfixed }) => open.length > 0 || unfixed.length > 0;

function passedProbe(step) {
  return step.kind === 'check' && verdictIn(step) === 'passed' && verificationExitOf(step.command, step.exit) === 0
    && probeReceiptOf(step.output) !== null;
}

// Probes can veto a distillation, never supply a passing test or a work turn.
// Each check invocation is an independent obligation. A broader test or a
// different probe selection cannot satisfy it, and an edit invalidates all.
function ordinaryWork(turns) {
  if (turns.some(turn => turn.probesOmitted)) return { work: turns, ready: false };
  if (!turns.some(turn => turn.steps.some(step => pytestProbeModeOf(step.command)))) return { work: turns, ready: true };
  let green = false;
  const probes = new Map();
  const work = [];
  for (const turn of turns) {
    const steps = turn.steps.filter(step => {
      const mode = pytestProbeModeOf(step.command);
      if (mode) {
        // Keep the selection intact. Checking another file cannot close a recorded baseline.
        const selection = step.command.replace(/--evolver-probes(?:=|\s+)(["']?)(?:check|record)\1(?=$|[\s"'])/u, '--evolver-probes');
        probes.set(selection, mode === 'check' && green && passedProbe(step));
        return false;
      }
      if (step.kind === 'edit') {
        green = false;
        for (const command of probes.keys()) probes.set(command, false);
      }
      if (step.kind === 'check') green = verdictIn(step) === 'passed' && (step.exit == null || step.exit === 0);
      return true;
    });
    if (steps.length || !turn.steps.length) work.push({ ...turn, steps });
  }
  return { work, ready: green && [...probes.values()].every(Boolean) };
}

/**
 * The verdict on a session's work turns, by how the last work turn ended. Its last check passed: `passed` in the
 * `verified` tier with at least MIN_WORK_TURNS turns or one closed error episode. It ran no check: `passed` in the
 * `experiential` tier with enough turns, whatever ran before, the model judging what is worth keeping. Its last check's
 * result is unknown: the same, unless a failure was left open or passed again with no edit (`last_check_unknown`). Its
 * last check failed: `last_check_failed`. A distillation the person asks for (`needsAmount: false`) waives the amount
 * down to one work turn, never the evidence of a verified one.
 */
export function gateOf(turns, { needsAmount = true } = {}) {
  const { work, ready } = ordinaryWork(turns);
  const episodes = errorEpisodesOf(work);
  const corrections = correctionEpisodesOf(work);
  const facts = { workTurns: work.length, episodes: episodes.closed.length, corrections: corrections.closed.length };
  if (!ready) return { ...facts, passed: false, reason: GATE_REASONS.PROBES_UNVERIFIED };
  const end = endOf(work);
  if (!end.tier || (end.reason === GATE_REASONS.LAST_CHECK_UNKNOWN && isUnsettled(episodes))) return { ...facts, passed: false, reason: end.reason };
  // A correction still open at the range's end is an error the session has not fixed: nothing to learn from yet.
  const lastIsCorrected = Boolean(turns.at(-1)?.correction);
  const enough = facts.workTurns >= (needsAmount ? MIN_WORK_TURNS : 1) || (end.tier === GATE_TIERS.VERIFIED && facts.episodes > 0)
    || (facts.corrections > 0 && !lastIsCorrected);
  if (!enough) return { ...facts, passed: false, reason: GATE_REASONS.TOO_LITTLE_WORK };
  return { ...facts, passed: true, tier: end.tier, reason: end.reason };
}

/** Whether `turns` end on a fixed error that has not failed again: an error episode is due once the session is quiet. */
export function isEpisodeReady(turns) {
  const { closed, open } = errorEpisodesOf(turns);
  const gate = gateOf(turns);
  if (closed.length > 0 && !closed.some((identity) => open.includes(identity)) && gate.tier === GATE_TIERS.VERIFIED) return true;
  return gate.passed && correctionEpisodesOf(turns).closed.length > 0 && !turns.at(-1)?.correction;
}

const GATE_DETAILS = {
  [GATE_REASONS.LAST_CHECK_FAILED]: () => 'the last check failed',
  [GATE_REASONS.LAST_CHECK_UNKNOWN]: () => 'the last check\'s result is unknown',
  [GATE_REASONS.PROBES_UNVERIFIED]: () => 'verify the edited files with an ordinary check, then repeat the requested probes',
  [GATE_REASONS.TOO_LITTLE_WORK]: ({ workTurns }) => `${workTurns} of ${MIN_WORK_TURNS} work turns and no fixed error or accepted correction`,
};

/** The gate's verdict in a few words, for the person. */
export const gateDetailOf = (gate) => GATE_DETAILS[gate.reason]?.(gate) ?? String(gate.reason);
