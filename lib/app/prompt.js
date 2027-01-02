// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { draftSourcesOf, withoutDraftsForTurn } from '../distill.js';
import { rangeOf, withAcceptance, withCorrection, withSessionActivity } from '../distill/range.js';
import { correctionTextOf } from '../distill/work-turn.js';
import { promptTextOf, recallStrategy, recentTurnsOf, sessionTitleOf, taskTextOf } from '../recall.js';
import { SELF_ASSESSMENT_INSTRUCTION } from '../self-assessment.js';
import { correctionReportsOf, followUpLabelOf } from '../session/follow-ups.js';
import { boundTurn, joinedWaiting, listedIdsOf, openedTurn, ownsOpenTurn, sessionOf, withInjection, withShown, withTurnHead, withWaiting, withWithheld } from '../session/state.js';
import { scheduleDueDistillation } from './distill-session.js';
import { recallDecisionOf } from './recall-choice.js';
import { recallRequestOf } from './recall-request.js';
import { TASKS } from './ports.js';

// The last paragraph of every injected strategy: the agent closes its answer with a one-line verdict on the strategy
// (see lib/self-assessment.js), which the person reads and the turn's reuse report carries as the agent's claim.
export const CLOSING = `${SELF_ASSESSMENT_INSTRUCTION}\nApply them where they fit.`;
// A Recipe still pending this close to the hook's deadline gives way to the single strategy, which needs the rest to be booked.
const RECIPE_MARGIN_MS = 300;
const LATE_RECIPE_WAIT_MS = 6_000;
// A recall that missed the prompt goes on in the background for the turn's first tool result, which comes later still.
const DEFERRED_RECALL_MS = 30_000;
const DEFER_GRACE_MS = 1_000;

// An older plugin version ending the session drops its epoch; the range holding the corrected turn, or its newest
// draft, keeps it.
async function sourceEpochOf({ candidates, drafts }, sessionId, turn) {
  const saved = await drafts.read();
  const ofSession = (Array.isArray(saved) ? saved : []).filter((draft) => draft?.sessionId === sessionId);
  const range = rangeOf(await candidates.read(), sessionId);
  const work = range?.turns.find((read) => read.turn === turn);
  const ofRange = work ? [{ at: range.at, turn, sessionEpoch: work.sessionEpoch ?? range.sessionEpoch }] : [];
  const sources = [...ofRange, ...ofSession.flatMap(draftSourcesOf)];
  return sources.filter((source) => source?.turn === turn && source.sessionEpoch !== undefined).sort((left, right) => right.at - left.at)[0]?.sessionEpoch;
}

async function markedCorrection(ports, sessionId, { turn, sessionEpoch }) {
  if (turn === 0) return { turn };
  const epoch = sessionEpoch ?? await sourceEpochOf(ports, sessionId, turn);
  await ports.draftCorrections.mark(sessionId, turn, epoch);
  return { turn, sessionEpoch: epoch };
}

// The lock only orders the mark against a publication's last check. One held past its wait must not cost the person
// their turn and its recall, so the correction is then recorded without it and the hook reports the skipped lock.
async function recordedCorrection(ports, sessionId, session) {
  const mark = () => markedCorrection(ports, sessionId, session);
  try {
    return await ports.draftCorrections.withSession(sessionId, mark);
  } catch (error) {
    if (error?.code !== 'ELOCKED') throw error;
    return { ...(await mark()), skipped: error };
  }
}

/**
 * The next prompt is the only verdict on a turn available without asking anyone: a correction stays with the last
 * turn in the session's range, for distillation to read, takes back the drafts distilled from that turn before it,
 * and the last turn's reuses are reported again under `:correction`. The turn is marked corrected first, so a draft's
 * confirmation or publication sees the mark, and the range changes before drafts are removed, so a draft written
 * after the removal still sees the turn it read changed. The caller records the prompt as the session's activity
 * when it opens the turn. Answers the error of a correction lock it had to go without, and whether reports were queued.
 */
async function labelFollowUp(ports, sessionId, prompt) {
  const { sessions, candidates, drafts, reports, clock } = ports;
  const label = followUpLabelOf(prompt);
  const session = sessionOf(await sessions.read(sessionId));
  let skipped;
  if (label === 'correction') {
    const correction = await recordedCorrection(ports, sessionId, session);
    skipped = correction.skipped;
    await candidates.update((pending) => withCorrection(pending, sessionId, session.turn, correctionTextOf(promptTextOf(prompt)), clock.now(), correction));
    if (correction.turn > 0) await drafts.update((list) => withoutDraftsForTurn(list, sessionId, correction.turn, correction.sessionEpoch));
  }
  // Acceptance closes a correction episode: the last turn redid what the person corrected, and they took it.
  if (label === 'praise' && session.turn > 0) {
    await candidates.update((pending) => withAcceptance(pending, sessionId, session.turn, clock.now(), session));
  }
  // Read again: a turn end that overlapped the waits above may have left newer reuses to label.
  const { labelable } = sessionOf(await sessions.read(sessionId));
  const queued = correctionReportsOf(labelable, label, sessionId);
  if (queued.length > 0) await reports.enqueue(queued);
  return { skipped, reportsQueued: queued.length > 0 };
}

// The lifecycle lock only orders a prompt against a session end's last writes. One held past its wait, as by a killed
// session-end hook, must not cost the person their turn, so the turn then opens without it and the hook reports it.
async function fencedOpen(ports, sessionId, open) {
  let entered = false;
  let opened;
  try {
    await ports.sessions.withSession(sessionId, async () => {
      entered = true;
      opened = await open();
    });
    return { opened };
  } catch (error) {
    if (error?.code !== 'ELOCKED' || (entered && !opened)) throw error;
    // A failed release can follow a successful open. Keep the turn that was already written.
    return { opened: opened ?? await open(), skipped: error };
  }
}

/** A recall's match when it brings a strategy (`{ ids, text, stepTexts? }`, a Recipe's steps or one asset) or candidates (`{ offered, text }`), else null. */
const strategyOf = (match) => ((match?.ids?.length || match?.offered?.length) && match.text ? match : null);

/** Books a recalled strategy into `turn` and answers its text, '' when it brings none or books nothing new. */
export async function booked({ sessions, clock }, sessionId, owner, match) {
  if (!strategyOf(match)) return '';
  let added = false;
  await sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    if (!ownsOpenTurn(session, owner)) return undefined;
    const result = withInjection(session, match, owner.turn, clock.now());
    added = result.added;
    return result.next;
  });
  return added ? match.text : '';
}

async function shown({ sessions }, sessionId, owner, ids) {
  let isOpen = false;
  await sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    const next = ownsOpenTurn(session, owner) ? withShown(session, ids, owner.turn) : undefined;
    isOpen = Boolean(next);
    return next;
  });
  return isOpen;
}

async function waitForToolResult({ sessions }, sessionId, owner, match) {
  const strategy = strategyOf(match);
  if (strategy) await sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    return ownsOpenTurn(session, owner) ? withWaiting(session, strategy, owner.turn) : undefined;
  });
}

/** What the Hub judges a turn's recall against: the session's task and, where known, its recent turns and title. */
function recallContextOf(session) {
  if (!session.task) return null;
  const recentTurns = recentTurnsOf(session.recentTurns);
  const title = sessionTitleOf(session.title);
  return { task: session.task, trigger: 'turn_start', ...(recentTurns.length > 0 && { recent_turns: recentTurns }), ...(title && { title }) };
}

/** Remembers a trial Gene the Proxy withheld from the open turn, which that turn's end reports as a control. */
export const rememberWithheld = ({ sessions }, sessionId, owner) => (withheld) =>
  sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    return ownsOpenTurn(session, owner) ? withWithheld(session, withheld, owner.turn) : undefined;
  });

// `session` is the session as this turn opened it: a prompt that opens the next turn while this recall runs must not
// lend it its task, title or recent turns.
async function recalled(ports, sessionId, { session, prompt, projectDir, waitMs, keepLate, holdForToolResult, lateAtToolResult, choiceModel }) {
  const owner = { turn: session.turn, sessionEpoch: session.sessionEpoch };
  const listedIds = listedIdsOf(session);
  const context = recallContextOf(session);
  // Without a late answer the wait cancels every request when it ends anyway, so a request may run for all of it. A host
  // that sends a missed recall to the background needs the wait to end first: a request cut at or before it (the
  // Proxy client's own default is 8 s) settles the recall empty, and it would never be deferred.
  const timeoutMs = lateAtToolResult ? waitMs + DEFER_GRACE_MS : keepLate ? 0 : waitMs;
  const { request: proxyFetch, signal, cancel } = recallRequestOf(ports.proxy, { timeoutMs });
  const recipeCutoff = ports.clock.sleep(waitMs > 0 ? Math.max(0, waitMs - RECIPE_MARGIN_MS) : LATE_RECIPE_WAIT_MS, signal);
  const onWithheld = rememberWithheld(ports, sessionId, owner);
  const text = promptTextOf(prompt);
  let lastTrace = null;
  const onTrace = (trace) => { lastTrace = trace; };
  const recall = recallStrategy(proxyFetch, text, { context, projectDir, listedIds, onWithheld, onTrace, closingOf: () => CLOSING, recipeCutoff, decide: recallDecisionOf(ports, { choiceModel, signal, cutoff: recipeCutoff }) });
  const TIMED_OUT = Symbol('timed out');
  const match = waitMs > 0 ? await Promise.race([recall, ports.clock.sleep(waitMs, signal).then(() => TIMED_OUT)]) : TIMED_OUT;
  if (match !== TIMED_OUT || !keepLate) cancel();
  if (match !== TIMED_OUT && holdForToolResult) {
    await waitForToolResult(ports, sessionId, owner, match);
    return {};
  }
  if (match !== TIMED_OUT) return { match };
  if (lateAtToolResult) return { deferred: true };
  if (!keepLate) return {};
  const late = recall.then((landed) => (strategyOf(landed) ? {
    text: landed.text,
    show: () => shown(ports, sessionId, owner, landed.ids),
    join: async () => (await booked(ports, sessionId, owner, landed)) !== '',
  } : null)).catch(() => null).finally(cancel);
  // A turn nobody typed for (a task notification) recalls for nothing, which is no decision to show.
  const traced = text ? late.then(() => lastTrace) : null;
  return { late, ...(traced && { traced }) };
}

// The commit a turn begins on is where a range of work turns starting with it takes its diff from, so work it commits
// still shows. Read alongside the recall, it costs the prompt no wait of its own.
async function rememberTurnHead({ project, sessions }, sessionId, { turn, sessionEpoch, projectDir }) {
  let head = null;
  try {
    head = await project?.head?.(projectDir);
  } catch {
    return;
  }
  if (head) await sessions.update(sessionId, (stored) => stored.sessionEpoch === sessionEpoch ? withTurnHead(sessionOf(stored), head, turn) : undefined);
}

/**
 * Opens the session's next turn and recalls one strategy for it within `waitMs`: a hook cannot add context once
 * it has answered. With `keepLate`, for a host that can add context to a running turn, a slower recall keeps going:
 * `late` resolves to `{ text, show, join }`. `show()` answers whether the turn is still open and keeps the strategy
 * out of the session's later recalls, for a host that adds it before a model step carries it; `join()` books it,
 * only while the turn is still open, once a model step does; `traced` resolves, with it, to the recall's last trace
 * (`recallStrategy`'s `onTrace`), or is absent for a turn nobody typed for. With `holdForToolResult`, for a host whose prompt hook
 * cannot add context, a strategy that lands in time waits for the turn's first tool result instead (see
 * `takeWaitingStrategy`). A plugin command's turn keeps the last real turn's reuses for the next prompt to label, is
 * recalled for nothing and never joins the session's range of work turns. `skipped` is the error of a correction or
 * session lifecycle lock the prompt went without. `choiceModel` is the model that picks among a PrivateHub's candidates
 * (see `recallDecisionOf`).
 */
export async function promptSubmitted(ports, { sessionId, prompt, projectDir = null, turnId = null, turnStart = null, hostTurn = null, title = '', isCommand = false, waitMs, keepLate = false, holdForToolResult = false, lateAtToolResult = false, choiceModel = null }) {
  const labelled = isCommand ? {} : await labelFollowUp(ports, sessionId, prompt);
  const pid = ports.owner.current();
  const fenced = await fencedOpen(ports, sessionId, async () => {
    if (!isCommand) await ports.candidates.update((pending) => withSessionActivity(pending, sessionId, ports.clock.now()));
    return ports.sessions.update(sessionId, (stored) =>
      openedTurn(sessionOf(stored), { turnId, turnStart, hostTurn, prompt: prompt ? promptTextOf(prompt) : null, task: taskTextOf(prompt), title, pid, isCommand, now: ports.clock.now() }));
  });
  const { opened } = fenced;
  const skipped = labelled.skipped ?? fenced.skipped;
  if (!isCommand) await scheduleDueDistillation(ports, labelled.reportsQueued ? [TASKS.DRAIN] : []);
  const wantsRecall = !isCommand && ports.settings?.recall !== false;
  const recall = wantsRecall ? recalled(ports, sessionId, { session: sessionOf(opened), prompt, projectDir, waitMs, keepLate, holdForToolResult, lateAtToolResult, choiceModel }) : {};
  const headRead = isCommand || !projectDir ? null : rememberTurnHead(ports, sessionId, { turn: opened.turn, sessionEpoch: opened.sessionEpoch, projectDir });
  const [{ match, late, traced, deferred }] = await Promise.all([recall, headRead]);
  // A recall ready before the parallel HEAD read can still belong to a superseded turn.
  const injection = await booked(ports, sessionId, opened, match);
  return { turn: opened.turn, sessionEpoch: opened.sessionEpoch, injection, ...(late && { late }), ...(traced && { traced }), ...(deferred && { deferred }), ...(skipped && { skipped }) };
}

/**
 * Recalls again, in the background, for a turn whose prompt recall missed the hook's wait, and leaves the strategy
 * waiting for that turn's next tool result. Nothing happens once the turn has closed or another turn has opened; a turn
 * that runs no tool after it lands never gets it, and it is neither reported nor kept out of later recalls.
 */
export async function recallForToolResult(ports, { sessionId, projectDir = null, turn, sessionEpoch }) {
  if (ports.settings?.recall === false) return;
  const owner = { turn, sessionEpoch };
  const session = sessionOf(await ports.sessions.read(sessionId));
  if (!ownsOpenTurn(session, owner) || !session.prompt) return;
  const context = recallContextOf(session);
  const { request: proxyFetch, signal, cancel } = recallRequestOf(ports.proxy, { timeoutMs: DEFERRED_RECALL_MS });
  try {
    const match = await recallStrategy(proxyFetch, promptTextOf(session.prompt), {
      context, projectDir, listedIds: listedIdsOf(session), onWithheld: rememberWithheld(ports, sessionId, owner),
      closingOf: () => CLOSING, recipeCutoff: ports.clock.sleep(LATE_RECIPE_WAIT_MS, signal), decide: recallDecisionOf(ports, { signal }),
    });
    await waitForToolResult(ports, sessionId, owner, match);
  } finally {
    cancel();
  }
}

/**
 * The strategy waiting for the open turn's first tool result, booked as injected now that the host adds it there; ''
 * when none waits, the turn it waited for has ended, or the result names another turn than the open one. Only one
 * tool result of a turn takes it.
 */
export async function takeWaitingStrategy({ sessions, clock }, { sessionId, turnId = null, expectedTurn = null }) {
  const owner = sessionOf(await sessions.read(sessionId));
  if (!owner.waiting || (expectedTurn && !ownsOpenTurn(owner, expectedTurn))) return '';
  let text = '';
  await sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    if (!ownsOpenTurn(session, owner)) return undefined;
    const joined = joinedWaiting(session, { turnId, now: clock.now() });
    text = joined.text;
    return joined.next;
  });
  return text;
}

/**
 * The session's last turn, `{ turn, turnId, strategy }`, its strategy only while it is open, or null before the
 * first: a host whose injection lasts one model call replays it, and one more call of a closed turn opens none.
 */
export async function lastTurnOf({ sessions }, sessionId) {
  const session = sessionOf(await sessions.read(sessionId));
  return session.turn > 0 ? { turn: session.turn, turnId: session.turnId, strategy: session.open ? session.strategy : '' } : null;
}

/**
 * Adopts a strategy a command found into the session's ledger: for the turn it was found in, or the next one when
 * a command found it between turns, so that turn's end reports its reuse. Only for a host whose command answers
 * reach the model; a strategy the model never saw is no reuse.
 */
export async function adoptStrategy({ sessions, clock }, { sessionId, strategy }) {
  await sessions.update(sessionId, (stored) => {
    const session = sessionOf(stored);
    const turn = session.open && !session.isCommand ? session.turn : session.turn + 1;
    return withInjection(session, strategy, turn, clock.now()).next;
  });
}

/**
 * Binds the open turn to the id a host announces once it runs (see `boundTurn`); the turn, `{ turn, turnId,
 * sessionEpoch }`, or null when the announcement is not the open turn's.
 */
export async function turnStarted({ sessions }, { sessionId, turnId, prompt }) {
  const bound = await sessions.update(sessionId, (stored) => boundTurn(sessionOf(stored), { turnId, prompt: prompt ? promptTextOf(prompt) : '' }));
  return bound ? { turn: bound.turn, turnId: bound.turnId, sessionEpoch: bound.sessionEpoch } : null;
}
