// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { verdictOf } from '../checks.js';
import { gateOf } from '../distill/gate.js';
import { DIFF_OMITTED } from '../distill/project-diff.js';
import { baseFor, rangeOf, withSessionActivity, withWorkTurn, withoutWorkTurn } from '../distill/range.js';
import { isWorkTurn, workTurnOf } from '../distill/work-turn.js';
import { answerTextOf } from '../recall.js';
import { reportedReuseOf } from '../reuse.js';
import { closingAssessmentOf } from '../self-assessment.js';
import { closedTurn, isSettling, markedReported, pendingReportsOf, sessionOf, settledSession, unreportedOf, withPendingReports } from '../session/state.js';
import { trialControlEntriesOf, unsettledControlOf } from '../trial-control.js';
import { reasonOfNativeStatus } from '../turn-outcomes.js';
import { turnRecordOf } from '../turn/record.js';
import { scheduleDueDistillation } from './distill-session.js';
import { TASKS } from './ports.js';
import { adoptAssessedOffer } from './recall-choice.js';
import { OBSERVED, taskSessionId, turnReportsOf } from './turn-reports.js';

const SETTLE_POLL_MS = 100;
// How long, from the moment the last turn began closing, a prompt waits for that turn's end to finish writing, so a
// correction lands on a work turn that exists.
const SETTLING_WAIT_MS = 2_000;
const MAX_REJUDGE_HISTORY = 20;

const sameTurn = (session, expected) => session.turnId === expected.turnId && session.turn === expected.turn && session.sessionEpoch === expected.sessionEpoch;
const ownsSettlement = (session, expected) => sameTurn(session, expected) && session.settling === expected.settling
  && session.rejudgeRevision === expected.rejudgeRevision;

// A turn end that began later (a re-judge of the same turn) owns `settling` from then on; an earlier one leaves it.
// A native turn whose evidence or bookkeeping could not finish reopens for the next turn end or recovery. A host that
// told the turn's answer among its tool notes, not at its end, leaves it to the turn's record.
const settleTurn = (ports, sessionId, opened, reopen = false, recordedAnswer = '') => ports.sessions.update(sessionId, (stored) => {
  const current = sessionOf(stored);
  if (!ownsSettlement(current, opened)) return undefined;
  const settled = { ...settledSession(current), ...(recordedAnswer && { answer: answerTextOf(recordedAnswer) }) };
  return reopen ? { ...settled, open: true, waiting: opened.waiting } : settled;
});

async function closeTurn({ sessions, clock }, sessionId, turnId, expected, closing) {
  let opened = null;
  await sessions.update(sessionId, (stored) => {
    if (expected && !sameTurn(sessionOf(stored), expected)) return undefined;
    const result = closedTurn(sessionOf(stored), turnId, clock.now(), closing);
    opened = result.opened && { ...result.opened, settling: result.next.settling };
    return result.next;
  });
  return opened;
}

// Reports are queued before their injections are marked reported, so a hook killed in between leaves an injection
// reported twice, which the outbox keys away, rather than never.
// Controls that could not be queued wait in the session for the next turn or session end. Hosts that accept inferred
// completion also retry unreported injections at the next turn end.
async function reportTurn(ports, sessionId, opened, { reason, checks, source, verified, answer = '' }) {
  const { identity, sessions, reports, clock, confirmTurnCompletion } = ports;
  await adoptAssessedOffer(ports, { sessionId, opened, answer });
  const assessment = closingAssessmentOf(answer);
  // Save the opt-out for delayed reports and plan delivery from that same session snapshot.
  const snapshot = assessment?.verdict === 'unused' ? await sessions.update(sessionId, (stored) => {
    if (stored.sessionEpoch !== opened.sessionEpoch) return undefined;
    const injected = { ...stored.injected };
    for (const [id, entry] of Object.entries(injected)) {
      if (entry.turn === opened.turn && !entry.reportedAt && !entry.pendingReport) injected[id] = { ...entry, unused: true };
    }
    return { ...stored, injected };
  }) : await sessions.read(sessionId);
  if (!snapshot || snapshot.sessionEpoch !== opened.sessionEpoch) return { queued: [], controls: 0, reuses: [], strategies: [] };
  const session = sessionOf(snapshot);
  // Native evidence covers exactly the turn that produced it.
  const due = verified ? unreportedOf(session, sessionId, opened.turn)
    .filter((asset) => !confirmTurnCompletion || asset.turn === opened.turn) : [];
  const queued = turnReportsOf(identity, due, { reason, checks, source, assessment, turn: opened.turn });
  const retries = confirmTurnCompletion ? pendingReportsOf(session, sessionId, opened.turn - 1) : [];
  const turnControls = verified ? trialControlsOf(identity, session, sessionId, opened, checks) : [];
  const controls = [...session.pendingControls, ...turnControls];
  const unsettled = turnControls.map(unsettledControlOf).filter((control) => control !== null);
  const reuses = queued.flatMap(({ report }) => report.evidence.applied === 'unused' ? [] : [reportedReuseOf(report)]);
  reuses.push(...unsettled);
  const result = { queued, controls: controls.length + retries.length, reuses, strategies: due.map((asset) => asset.strategyText) };
  try {
    await reports.enqueue([...retries.map(({ entry }) => entry), ...queued, ...controls]);
  } catch (error) {
    await sessions.update(sessionId, (stored) => {
      const current = sessionOf(stored);
      if (current.sessionEpoch !== opened.sessionEpoch) return undefined;
      const pending = confirmTurnCompletion ? withPendingReports(current, due, queued) : current;
      return withPendingControls(pending, controls);
    });
    // A native turn's reports wait in the session with their evidence, so its work is still recorded before the error.
    if (!confirmTurnCompletion) throw error;
    return { ...result, failure: error };
  }
  await sessions.update(sessionId, (stored) => {
    const current = sessionOf(stored);
    if (current.sessionEpoch !== opened.sessionEpoch) return undefined;
    const session = markedReported(current, [...due, ...retries.map(({ asset }) => asset)], clock.now()) ?? current;
    if (!sameTurn(session, opened)) return withoutPendingControls(session, controls);
    const keepsLabelable = opened.isCommand || queued.length + unsettled.length === 0;
    const labelable = keepsLabelable ? session.labelable : reuses;
    return { ...withoutPendingControls(session, controls), labelable };
  });
  return result;
}

// Keyed by withholding, so turn ends that overlap neither drop each other's pending controls nor queue one twice.
const controlKeyOf = ({ report }) => report.withheld_id;

function withPendingControls(session, controls) {
  const known = new Set(session.pendingControls.map(controlKeyOf));
  return { ...session, pendingControls: [...session.pendingControls, ...controls.filter((control) => !known.has(controlKeyOf(control)))] };
}

export function withoutPendingControls(session, queuedControls) {
  const queued = new Set(queuedControls.map(controlKeyOf));
  return { ...session, pendingControls: session.pendingControls.filter((control) => !queued.has(controlKeyOf(control))) };
}

function trialControlsOf(identity, { injected }, sessionId, opened, checks) {
  const injectedIds = new Set(Object.keys(injected).filter((assetId) => injected[assetId].turn === opened.turn));
  return trialControlEntriesOf({
    platform: identity.agent, taskSessionId: taskSessionId(identity, sessionId), sessionId, turn: opened.turn, withheld: opened.withheld ?? [], injectedIds, checks,
  });
}

const LEADING_CD = /^\s*cd\s+(?:"(\/[^"$`\\]+)"|'(\/[^']+)'|(\/(?:[^\s;&|'"$`\\]|\\ )+))\s*&&/;
// cmd accepts /d; PowerShell single-quoted literals escape an apostrophe by doubling it.
const LEADING_WINDOWS_CD = /^\s*cd\s+(?:\/d\s+)?(?:"([A-Za-z]:[\\/][^"]*)"|'([A-Za-z]:[\\/](?:[^']|'')*)'|([A-Za-z]:[\\/][^\s;&|"]*))\s*&&/i;
const DIRECTORY_CHANGE = /^\s*(?:cd|chdir|pushd|popd|set-location)(?=\s|[;&|)}]|$)/i;
const SHELL_PREFIX = /^\s*(?:\S*\/)?(?:bash|sh)\s+-l?c\s+['"]/;
const GROUP_PREFIX = /^\s*(?:[({]\s*)+/;

/**
 * The last of the check's consecutive literal absolute directory changes. Null without a known prefix,
 * undefined if a relative or wrapped directory change immediately follows that prefix.
 */
function checkedDirectoryOf(record) {
  let command = record.checks.at(-1)?.command ?? '';
  let directory = null;
  while (command) {
    const posix = LEADING_CD.exec(command);
    const change = posix ?? LEADING_WINDOWS_CD.exec(command);
    if (!change) break;
    const [, doubleQuoted, singleQuoted, bare] = change;
    directory = posix
      ? doubleQuoted ?? singleQuoted ?? bare.replaceAll('\\ ', ' ')
      : doubleQuoted ?? singleQuoted?.replaceAll("''", "'") ?? bare;
    command = command.slice(change[0].length);
  }
  if (directory === null) return null;
  const next = command.replace(GROUP_PREFIX, '').replace(SHELL_PREFIX, '').replace(GROUP_PREFIX, '');
  return DIRECTORY_CHANGE.test(next) ? undefined : directory;
}

/** The absolute directory resolved for the last check, or null when none is resolved. */
export function checkTreeOf(record) {
  return checkedDirectoryOf(record) ?? null;
}

async function snapshotIfReadable(project, dir, base, within = null, unreadable = null) {
  try {
    return await project.snapshot(dir, { base: base?.head ?? null, ...(within && { within }) });
  } catch {
    return unreadable;
  }
}

const UNREADABLE_TREE = Object.freeze({ diff_omitted: DIFF_OMITTED.UNAVAILABLE });

/**
 * The work tree the turn's last check saw: the one it changed to, while that is a worktree of the session's own
 * repository, so a session working in another worktree of its project replays that tree; the session's directory when
 * the check stayed there or changed to another repository, which is never read. A changed-to tree that cannot be read
 * (gone, or slower than a turn's end waits), or a later directory change we cannot resolve, is recorded as unavailable:
 * replaying the session's directory could verify the wrong files.
 */
async function checkedTreeSnapshot(project, record, projectDir, base) {
  const checked = checkedDirectoryOf(record);
  if (checked === undefined) return UNREADABLE_TREE;
  if (checked && projectDir && checked !== projectDir) {
    const elsewhere = await snapshotIfReadable(project, checked, base, projectDir, UNREADABLE_TREE);
    if (elsewhere) return elsewhere;
  }
  return projectDir ? snapshotIfReadable(project, projectDir, base) : null;
}

// The work a range starts with often answers an earlier request ("go on", "yes"): the session's first request and
// the typed turns just before it say what the work was for.
const leadOf = ({ task, prompt, recentTurns }) => ({ task: task && task !== prompt ? task : '', recent: recentTurns ?? [] });

// A range captured on one account must never be sent to a later turn's model route.
function canJoinRange(range, model) {
  // Work without a binding can accumulate evidence but cannot join a bound range or reach a model.
  if (!range || (!range.model && !model)) return true;
  return Boolean(model?.configDigest && model.selection && model.configDigest === range.model?.configDigest
    && JSON.stringify(model.selection) === JSON.stringify(range.model.selection));
}

const rangeInEpoch = (pending, sessionId, epoch) => {
  const range = rangeOf(pending, sessionId);
  return range?.sessionEpoch === epoch ? range : undefined;
};

function sameCandidateRevision(current, opened) {
  if (current.rejudgeRevision === opened.rejudgeRevision) return true;
  const revision = opened.rejudgeRevision ?? 0;
  const history = current.rejudgeHistory;
  // A gap means an older writer or the retention limit hid which turn was re-judged.
  return current.rejudgeRevision > revision && Array.isArray(history)
    && history.at(-1)?.revision === current.rejudgeRevision && history[0]?.revision <= revision + 1
    && !history.some((entry) => entry?.turn === opened.turn && entry.revision > revision);
}

// A re-judge reserves its revision under this same lock. Keep the check and the write together across stores.
function updateCandidateForTurn({ candidates, sessions }, sessionId, opened, mutate) {
  return sessions.withCandidate(sessionId, async () => {
    const current = await sessions.read(sessionId);
    if (current.sessionEpoch !== opened.sessionEpoch || !sameCandidateRevision(current, opened)) return undefined;
    return candidates.update(mutate);
  });
}

/**
 * A work turn joins the session's range, with the work tree its checks ran on: its diff against the commit the range
 * began on, taken now, while it is the tree the last check saw.
 */
async function rememberWorkTurn({ candidates, owner, clock, project, sessions, modelForTurn, confirmTurnCompletion }, sessionId, opened, { record, model, projectDir, source }) {
  if (opened.isCommand || !isWorkTurn(record)) return false;
  model ??= modelForTurn?.(sessionId, opened) ?? null;
  const pending = await candidates.read();
  const prior = rangeOf(pending, sessionId);
  const matching = rangeInEpoch(pending, sessionId, opened.sessionEpoch);
  if (modelForTurn && !canJoinRange(matching, model)) return false;
  const workTurn = workTurnOf({ turn: opened.turn, prompt: opened.prompt, record, answer: record.answer, head: opened.turnHead, now: clock.now() });
  const planned = matching ? baseFor(pending, sessionId, workTurn, opened) : workTurn.head ?? null;
  const snapshot = await checkedTreeSnapshot(project, record, projectDir, planned);
  const base = planned ?? (snapshot?.head ? { root: snapshot.root, head: snapshot.head } : null);
  // A detached observer's parent is a hook process, while the open turn carries the native owner.
  const pid = (confirmTurnCompletion ? opened.pid : null) ?? owner.current();
  const context = { base, project: snapshot, projectDir: projectDir ?? null, model, sessionEpoch: opened.sessionEpoch, pid, source, lead: leadOf(opened), now: clock.now() };
  return Boolean(await updateCandidateForTurn({ candidates, sessions }, sessionId, opened, (latest) => {
    const current = rangeOf(latest, sessionId);
    const sameEpoch = rangeInEpoch(latest, sessionId, opened.sessionEpoch);
    // Only replace a different epoch if it was already present before the snapshot.
    if (current && !sameEpoch && (!prior || current.sessionEpoch !== prior.sessionEpoch)) return undefined;
    if (modelForTurn && !canJoinRange(sameEpoch, model)) return undefined;
    return withWorkTurn(latest, sessionId, workTurn, context);
  }));
}

// A turn read from the host's own record can run again after its end without a new prompt (a background command
// finished); its reports went out and stay, but its place in the range is judged again on the whole turn: kept, with
// any correction it got, when it still did work, else taken out. An agent's report is its record, so a second one is
// a retry and changes nothing. The re-judge marks the session settling while it writes, like a first turn end, so a
// correction that arrives meanwhile waits for it.
async function rejudgeWorkTurn(ports, sessionId, turnId, { answer, model, projectDir, recordOf }) {
  const session = await ports.sessions.withCandidate(sessionId, () => ports.sessions.update(sessionId, (stored) => {
    const current = sessionOf(stored);
    if (current.open || current.isCommand || current.turnId !== turnId) return undefined;
    // The clock bounds waits. The revision fences re-judges that start in the same tick.
    const revision = (current.rejudgeRevision ?? 0) + 1;
    const prior = Array.isArray(current.rejudgeHistory) ? current.rejudgeHistory : [];
    const history = prior.at(-1)?.revision === revision - 1 ? prior.slice(1 - MAX_REJUDGE_HISTORY) : [];
    return {
      ...current, settling: ports.clock.now(), rejudgeRevision: revision,
      rejudgeHistory: [...history, { turn: current.turn, revision }],
    };
  }));
  if (!session) return;
  try {
    const record = await recordOf(session);
    const finished = { ...record, answer: String(answer || record.answer || '').trim() };
    // Save the observed answer before touching the candidate. Clearing settling may fail independently.
    if (finished.answer) await ports.sessions.update(sessionId, (stored) => {
      const current = sessionOf(stored);
      if (!ownsSettlement(current, session)) return undefined;
      return { ...current, answer: answerTextOf(finished.answer) };
    });
    const isWork = await rememberWorkTurn(ports, sessionId, session, { record: finished, model, projectDir, source: OBSERVED });
    if (!isWork) await updateCandidateForTurn(ports, sessionId, session, (pending) => rangeInEpoch(pending, sessionId, session.sessionEpoch)
      ? withoutWorkTurn(pending, sessionId, session.turn, session) : undefined);
  } finally {
    await settleTurn(ports, sessionId, session);
  }
}

/** The closed turn's evidence, read before anything is written; null once its session epoch has moved on. */
async function readTurnEvidence(ports, sessionId, opened, recordOf) {
  if ((await ports.sessions.read(sessionId)).sessionEpoch !== opened.sessionEpoch) return null;
  const observed = await recordOf?.(opened);
  if ((await ports.sessions.read(sessionId)).sessionEpoch !== opened.sessionEpoch) return null;
  const notes = await ports.notes.take(sessionId, opened);
  try {
    return { observed, notes, edits: await ports.baseline.take(sessionId, opened.turnId, opened) };
  } catch (error) {
    try { await notes.release(); } catch { /* Preserve the read failure if returning the notes is refused too. */ }
    throw error;
  }
}

/**
 * Closes the open turn (only `turnId`, when given) with how it ended — 'answer', 'aborted', 'refusal' or 'error' —
 * and what it did: `recordOf(openedTurn)` when the host keeps its own record (a transcript), else the tool notes. Every
 * injection of the turn is reported with that evidence, a trial Gene the Proxy withheld from it is reported as a
 * control, its reuses wait for the next prompt's label, its edits for the next session's retention check, and a work
 * turn joins the session's range for distillation; `isDistillable` says the range passes the gate now. `strategies`
 * holds the text of each strategy it reported. Null when no such turn was open.
 */
async function recordTurn(ports, sessionId, opened, { reason, answer, model, projectDir, source }, { observed, notes, edits }) {
  const ofThisTurn = (entry) => !entry.turnId || !opened.turnId || entry.turnId === opened.turnId;
  const record = observed ?? turnRecordOf(notes.notes.filter(ofThisTurn), { pairShellCalls: ports.confirmTurnCompletion });
  const finished = { ...record, answer: String(answer || record.answer || '').trim() };
  const isOrdered = Boolean(observed) || notes.ordered !== false;
  const verified = isOrdered && (!ports.confirmTurnCompletion || (reason === 'answer' && finished.answer
    && finished.checks.length > 0 && finished.checks.every((check) => verdictOf(check) !== 'unknown')));
  const { queued, controls, reuses, strategies, failure: reportFailure } = await reportTurn(ports, sessionId, opened,
    { reason, checks: finished.checks, source, verified, answer: finished.answer });
  if ((await ports.sessions.read(sessionId)).sessionEpoch !== opened.sessionEpoch) return null;
  let failure = reportFailure;
  // A prior attempt with cached reports may already have appended retention before its bookkeeping failed.
  const retentionMayHaveRun = Object.values(opened.injected ?? {})
    .some((entry) => entry?.turn === opened.turn && entry?.pendingReport);
  if (verified && edits.ordered !== false && !retentionMayHaveRun) {
    try { await ports.retention.remember({ sessionId, projectDir, reuses, editedBefore: edits.before }); }
    // An append can fail after writing: surface it after preserving the verified work, never retry it blindly.
    catch (error) { failure ??= error; }
  }
  const isWork = verified && await rememberWorkTurn(ports, sessionId, opened, { record: finished, model, projectDir, source });
  if (!isWork) await ports.candidates.update((pending) => rangeInEpoch(pending, sessionId, opened.sessionEpoch)
    ? withSessionActivity(pending, sessionId, ports.clock.now()) : undefined);
  const isDistillable = isWork && gateOf(rangeInEpoch(await ports.candidates.read(), sessionId, opened.sessionEpoch)?.turns ?? []).passed;
  return { turn: opened.turn, record: finished, reports: queued.map(({ report }) => report), strategies, isDistillable, controls, failure };
}

export async function turnEnded(ports, { sessionId, turnId, reason, answer = '', model = null, projectDir, recordOf = null, source = OBSERVED, expectedTurn, discardUndeliveredRecall, retrySettlement }) {
  const prior = retrySettlement?.pending;
  if (prior) {
    await settleTurn(ports, sessionId, prior.closed, prior.reopen);
    if (!prior.reopen) {
      // The work was already saved. Only finish closing and wake its outbox.
      await scheduleDueDistillation(ports, [TASKS.DRAIN]);
      retrySettlement.pending = null;
      return null;
    }
    expectedTurn = prior.closed;
  }
  const opened = await closeTurn(ports, sessionId, turnId, expectedTurn, { answer: answerTextOf(answer), discardUndeliveredRecall });
  if (retrySettlement) retrySettlement.pending = null;
  if (!opened) {
    if (ports.confirmTurnCompletion || !(turnId && recordOf && source === OBSERVED)) return null;
    await rejudgeWorkTurn(ports, sessionId, turnId, { answer, model, projectDir, recordOf });
    await scheduleDueDistillation(ports);
    return null;
  }
  let ended, evidence, processingComplete = false, cleanupFailure;
  try {
    evidence = await readTurnEvidence(ports, sessionId, opened, recordOf);
    if (evidence) ended = await recordTurn(ports, sessionId, opened, { reason, answer, model, projectDir, source }, evidence);
    processingComplete = true;
    if (evidence) {
      await evidence.notes.commit();
      await evidence.edits.commit();
    }
  } catch (error) {
    for (const lease of [evidence?.notes, evidence?.edits]) {
      // Keep the original failure; stale recovery can reclaim refused releases.
      try { await lease?.release?.(); } catch {}
    }
    if (!processingComplete) throw error;
    cleanupFailure = error;
  } finally {
    const reopen = ports.confirmTurnCompletion && !processingComplete;
    try {
      await settleTurn(ports, sessionId, opened, reopen, ended?.record.answer);
    } catch (error) {
      if (retrySettlement && ports.confirmTurnCompletion) {
        const { turn, turnId, sessionEpoch, settling, waiting, rejudgeRevision } = opened;
        retrySettlement.pending = { closed: { turn, turnId, sessionEpoch, settling, waiting, rejudgeRevision }, reopen };
      }
      throw error;
    }
  }
  if (!ended) {
    if (cleanupFailure) throw cleanupFailure;
    return null;
  }
  const { controls, failure, ...result } = ended;
  // An earlier attempt may have queued and acknowledged this turn's reports before candidate persistence failed.
  const reportedEarlier = Object.values(opened.injected ?? {}).some((entry) => entry?.turn === opened.turn && entry.reportedAt);
  const hasDelivery = result.reports.length > 0 || controls > 0 || reportedEarlier;
  await scheduleDueDistillation(ports, hasDelivery ? [TASKS.DRAIN] : []);
  if (failure || cleanupFailure) throw failure ?? cleanupFailure;
  return result;
}

function isWorthWaiting(session, now, openUntil) {
  if (session.open) return now < openUntil;
  return isSettling(session, now) && now < session.settling + SETTLING_WAIT_MS;
}

/** The evidence a host status row carries, when its record is the host's own (a session log), else `recordOf`. */
export const recordOfRow = (row, recordOf = null) => (row?.record ? () => row.record : recordOf);

/**
 * Before a new prompt: waits while the last turn's end is still writing (a bounded while), and up to `settleMs` for
 * a host that sends the next prompt before the last turn's end, then closes a turn still open as `as`: it never got
 * an end event. `recordOf` judges it on the host's own record, as its end would have.
 */
export async function closeUnfinishedTurn(ports, { sessionId, settleMs = 0, as = 'error', projectDir, recordOf = null }) {
  const session = await settledSessionOf(ports, sessionId, settleMs);
  if (!session.open) return;
  if (!ports.confirmTurnCompletion) return turnEnded(ports, { sessionId, reason: as, projectDir, recordOf, expectedTurn: session });
  const row = ports.turnStatus?.(sessionId, session.turnId);
  const reason = reasonOfNativeStatus(row?.status, true);
  const ended = await turnEnded(ports, {
    sessionId, turnId: session.turnId, reason: reason ?? (as === 'answer' ? 'error' : as), projectDir,
    answer: (reason && row.answer) || '', recordOf: reason ? recordOfRow(row, recordOf) : null, expectedTurn: session,
  });
  if (!ended) await settledSessionOf(ports, sessionId);
}

/** The session once its last turn's end has had its chance to arrive (up to `settleMs`) and finish writing. */
export async function settledSessionOf(ports, sessionId, settleMs = 0) {
  const openUntil = ports.clock.now() + settleMs;
  while (isWorthWaiting(sessionOf(await ports.sessions.read(sessionId)), ports.clock.now(), openUntil)) {
    await ports.clock.sleep(SETTLE_POLL_MS);
  }
  return sessionOf(await ports.sessions.read(sessionId));
}
