// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { sameDraftSource } from '../distill.js';
import { withOutcome } from '../distill/outcomes.js';
import { methodsReplyOf } from '../distill/method.js';
import { claimedDue, claimedOwn, hasDueRange, nextDueAt, rangeOf, rangeSessionOf, RETRY_BASE_MS, settledRange, TRIGGERS, withoutExpiredLeftovers } from '../distill/range.js';
import { isDiscarded, isParked, isSchemaRejection, isSettled, needsAgentModel, postedOutcomeOf, PRIVATE_PREVIEW_UNAVAILABLE } from '../distill/result.js';
import { DISTILL_TIMEOUT_MS, distillClaimed, distillationOf, draftWasCorrected, postedReply } from './distill-run.js';
import { TASKS } from './ports.js';
import { publishedDraft } from './commands/drafts.js';
import { taskSessionId } from './turn-reports.js';

export { DISTILL_TIMEOUT_MS, draftWasCorrected };
// A range due already was missed by the pass that just ran (it came due meanwhile) or by one that failed before
// settling: a wake-up a minute later takes it without respawning a failing worker in a loop. One still to come keeps
// its own time.
export const MIN_WAKE_DELAY_MS = 60_000;
const RATE_LIMIT_WAIT_CAP_MS = 6 * 60 * 60 * 1000;

async function claim({ candidates, owner, clock }, claimOf) {
  let claimed = null;
  await candidates.update((pending) => {
    const options = { pid: owner.self(), isGone: owner.isGone, now: clock.now() };
    const pruned = withoutExpiredLeftovers(pending, { ...options, blockedOnly: true });
    const result = claimOf(pruned ?? pending, options);
    claimed = result.claimed;
    return result.next ?? pruned;
  });
  return claimed;
}

// TODO(range.js owner): take `waitMs` into settledRange as an uncounted `retryAt`; it is set here only while that
// file is being changed elsewhere.
const settle = ({ candidates, clock }, claimed, { waitMs, ...decision }) => candidates.update((pending) => {
  const now = clock.now();
  const settled = settledRange(pending, claimed.sessionId, claimed.range, { ...decision, now });
  const range = settled?.[claimed.sessionId];
  return waitMs === undefined || !range ? settled : { ...settled, [claimed.sessionId]: { ...range, retryAt: now + waitMs } };
});

// Below the threshold, a session that ended is done with; one still open waits for more work. A distillation the
// person asked for leaves the range as it was, as does one whose answer was discarded: the range, with the
// correction that discarded it, waits for the next. A rate limit costs no try, only the wait it named or the first
// backoff.
function settlementOf(outcome, { trigger, explicit, countModelFailures }) {
  if (!outcome || outcome.status === 'stopped' || isDiscarded(outcome)) return {};
  if (isParked(outcome)) return { blocked: outcome.reason };
  if (outcome.status === 'rate_limited') return { waitMs: Math.min(outcome.retryAfterMs ?? RETRY_BASE_MS, RATE_LIMIT_WAIT_CAP_MS) };
  if (outcome.status === 'below_threshold') return explicit ? {} : trigger === TRIGGERS.SESSION_END ? { consume: true } : { hold: true };
  // The work can still yield a private draft with a compatible Proxy.
  if (explicit && outcome.results?.some(({ status, reason }) =>
    status === 'failed' && reason === PRIVATE_PREVIEW_UNAVAILABLE)) return {};
  if (isSettled(outcome)) return { consume: true };
  return { counted: countModelFailures || !needsAgentModel(outcome) };
}

// A run its process stopped for shutdown only gives its claim back: the next start tries the range again.
// One that threw gives its claim back too, so this live process can try the range again.
async function run(ports, claimed, { focus = '', explicit = false, countModelFailures = true } = {}) {
  let outcome;
  try {
    outcome = await distillClaimed(ports, claimed, { focus, explicit });
  } finally {
    await settle(ports, claimed, settlementOf(outcome, { trigger: claimed.trigger, explicit, countModelFailures }));
  }
  return outcome;
}

// A draft reported as made must still be saved as made, and not corrected since, when the person reads the answer.
async function confirmedDraft(ports, list, result) {
  const saved = Array.isArray(list) && list.some((draft) => !draft.pendingCandidateCheck && sameDraftSource(draft, result.draft));
  return saved && !(await draftWasCorrected(ports, result.draft)) ? result : { status: 'draft_missing', title: result.title };
}

async function confirmDraftOutcomes(ports, outcomes) {
  const isDrafted = (result) => result.status === 'drafted';
  if (!outcomes.some((outcome) => outcome.results?.some(isDrafted))) return outcomes;
  const list = await ports.drafts.read();
  return Promise.all(outcomes.map(async (outcome) => {
    if (!outcome.results?.some(isDrafted)) return outcome;
    const results = await Promise.all(outcome.results.map((result) => (isDrafted(result) ? confirmedDraft(ports, list, result) : result)));
    return { ...outcome, ...postedOutcomeOf(results) };
  }));
}

// A command run outside any session (a terminal) acts on the newest range, or the one a Gene was written for.
async function sessionToDistill({ candidates }, { sessionId, anySession, writtenFor }) {
  if (!anySession) return sessionId;
  const pending = await candidates.read();
  if (writtenFor === undefined) return rangeOf(pending, sessionId) ? sessionId : rangeSessionOf(pending) ?? sessionId;
  return rangeSessionOf(pending, (id, range) => candidates.referenceOf(id, range) === writtenFor) ?? sessionId;
}

/**
 * Distills the session's range now (with `anySession`, the newest one when the session has none), below the amount
 * of work the background waits for but never without a passing check. A try the model failed costs no attempt here,
 * and the answer carries `agentGene` (the prompt, and `writtenFor`, the reference of the range it was written for) so
 * a host whose own agent can write the methods may hand it over.
 */
export async function distillSession(ports, { sessionId: asked, focus = '', anySession = false }) {
  const sessionId = await sessionToDistill(ports, { sessionId: asked, anySession });
  if (!rangeOf(await ports.candidates.read(), sessionId)) return { status: 'nothing' };
  const claimed = await claim(ports, (pending, owner) => claimedOwn(pending, sessionId, owner));
  if (!claimed) return rangeOf(await ports.candidates.read(), sessionId) ? { status: 'busy' } : { status: 'nothing' };
  const outcome = await run(ports, { ...claimed, trigger: TRIGGERS.SESSION_END }, { focus, explicit: true, countModelFailures: false });
  await armDistillWakeUp(ports);
  if (!needsAgentModel(outcome)) return (await confirmDraftOutcomes(ports, [outcome]))[0];
  const range = rangeOf(await ports.candidates.read(), sessionId);
  if (!range) return outcome;
  const { gate, prompt } = distillationOf(range, { explicit: true, focus });
  return gate.passed ? { ...outcome, agentGene: { writtenFor: ports.candidates.referenceOf(sessionId, range), prompt } } : outcome;
}

async function releaseClaims({ candidates, clock }, claims) {
  if (claims.length === 0) return;
  await candidates.update((pending) => {
    const release = (table, { sessionId, range }) => settledRange(table, sessionId, range, { now: clock.now() }) ?? table;
    const released = claims.reduce(release, pending);
    return released === pending ? undefined : released;
  });
}

/** Distills the ranges that are due: their session is over (ended, or killed with its owner), quiet, or fixed an error. */
export async function distillDue(ports) {
  const claims = (await claim(ports, claimedDue)) ?? [];
  const outcomes = [];
  for (const [index, claimed] of claims.entries()) {
    try {
      outcomes.push(await run(ports, claimed));
    } catch (error) {
      await releaseClaims(ports, claims.slice(index + 1));
      throw error;
    }
  }
  return autoPublished(ports, await confirmDraftOutcomes(ports, outcomes));
}

/**
 * With `autoPublish` on, each draft a background distillation just confirmed goes to the Hub for review, exactly as
 * `/evolver-drafts publish` would send it: corrected or unconfirmed drafts are refused the same way, and the Hub, not
 * the plugin, decides what is accepted. The list is read again before each draft, and a draft is taken only when the
 * row saved now is the very draft this run confirmed (same id and source), so a newer or replaced draft is never sent
 * in its place. Each attempt, and each draft it had to leave, is logged; a log that cannot be written never stops
 * the rest, and a failure keeps the draft for the person.
 */
async function autoPublished(ports, outcomes) {
  if (ports.settings?.autoPublish !== true) return outcomes;
  const fresh = outcomes.flatMap((outcome) => outcome.results ?? []).filter((result) => result.status === 'drafted' && result.draft);
  for (const { draft } of fresh) {
    const list = await ports.drafts.read();
    const saved = (Array.isArray(list) ? list : []).find((row) => row.id === draft.id && sameDraftSource(row, draft));
    const published = skippedPublicationOf(saved) ?? await attemptedPublication(ports, saved);
    await loggedPublication(ports, saved ?? draft, published);
  }
  return outcomes;
}

// A draft rewritten under the same source is the newer run's to confirm, and that run publishes it.
function skippedPublicationOf(saved) {
  if (!saved) return { ok: false, skipped: true, text: 'the confirmed draft was no longer saved as distilled' };
  if (saved.pendingCandidateCheck) return { ok: false, skipped: true, text: 'a newer distillation of the same work is checking it; that run publishes it once confirmed' };
  return null;
}

async function attemptedPublication(ports, draft) {
  try {
    return await publishedDraft(ports, draft, ports.scheduler?.signal);
  } catch (error) {
    return { ok: false, text: String(error?.message ?? error) };
  }
}

async function loggedPublication(ports, draft, published) {
  const status = published.ok ? 'published' : published.skipped ? 'publish_skipped' : 'publish_failed';
  try {
    await ports.outcomes?.update((log) => withOutcome(log, {
      status, title: draft.title, by: 'auto_publish', ...(!published.ok && { error: published.text }),
      session: taskSessionId(ports.identity, draft.sessionId), at: ports.clock.now(),
    }));
  } catch {
    // The publication stands, or the draft stays for the person; a lost log line costs neither.
  }
}

/** Whether distillation runs in the background here: a model outside the conversation, and the person did not turn it off. */
export const distillsInBackground = ({ model, settings }) => Boolean(model) && model.background !== false && settings?.autoDistill !== false;

/**
 * Arms the worker for when the next range comes due (quiet long enough, or its retry delay over), or, also where
 * nothing distills in the background, for when a blocked route expires: a session left open sends no event then.
 */
export async function armDistillWakeUp(ports) {
  const now = ports.clock.now();
  const at = nextDueAt(await ports.candidates.read(), { now, isGone: ports.owner.isGone, includeDistillation: distillsInBackground(ports) });
  if (at !== null) ports.scheduler.wakeAt(at > now ? at : now + MIN_WAKE_DELAY_MS, [TASKS.DISTILL]);
}

/**
 * Starts background distillation when a range is due for it, else arms it for the next one to come due, so a
 * session that never ends still gets its draft; a distillation started here arms the next wake-up once it ran.
 */
export async function scheduleDueDistillation(ports, alongside = []) {
  const isDue = distillsInBackground(ports) && hasDueRange(await ports.candidates.read(), { now: ports.clock.now(), isGone: ports.owner.isGone });
  const tasks = [...alongside, ...(isDue ? [TASKS.DISTILL] : [])];
  if (tasks.length > 0) ports.scheduler.schedule(tasks);
  if (!isDue) await armDistillWakeUp(ports);
}

/** Drops the leftovers that waited too long for a Gene: without a model here, nothing else would take them. */
export async function dropExpiredLeftovers({ candidates, owner, clock }) {
  await candidates.update((pending) => withoutExpiredLeftovers(pending, { now: clock.now(), isGone: owner.isGone }));
}

/**
 * Posts the methods the agent's own model wrote for the range it was asked about (`writtenFor`, its reference), or
 * settles the range when the agent judged it not worth one. Methods written for a range that changed since are not
 * sent: the record lines they cite may no longer be the ones they meant.
 */
export async function postAgentGene(ports, { sessionId: asked, text, writtenFor, anySession = false }) {
  const sessionId = await sessionToDistill(ports, { sessionId: asked, anySession, writtenFor });
  if (!methodsReplyOf(text)) return { status: 'unparsed' };
  const claimed = await claim(ports, (pending, owner) => claimedOwn(pending, sessionId, owner));
  if (!claimed) return rangeOf(await ports.candidates.read(), sessionId) ? { status: 'busy' } : { status: 'nothing' };
  let outcome;
  try {
    const distillation = distillationOf(claimed.range, { explicit: true });
    outcome = ports.candidates.referenceOf(sessionId, claimed.range) === writtenFor && distillation.gate.passed
      ? await postedReply(ports, { ...claimed, trigger: TRIGGERS.SESSION_END, exact: true }, distillation, { text })
      : { status: 'dropped' };
  } finally {
    await settle(ports, claimed, { consume: isSettled(outcome), counted: isSchemaRejection(outcome) });
    await armDistillWakeUp(ports);
  }
  return (await confirmDraftOutcomes(ports, [outcome]))[0];
}
