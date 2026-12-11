// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { draftSourcesOf, withConfirmedDraft, withDraft, withoutCorrectedDraft } from '../distill.js';
import { corpusEntryOf, withCorpusEntry } from '../distill/corpus.js';
import { gateDetailOf, gateOf } from '../distill/gate.js';
import { withOutcome } from '../distill/outcomes.js';
import { MODEL_ERROR } from '../distill/model-error.js';
import { methodsAnswerOf, methodTitleOf, rewritePromptOf, sendableOf } from '../distill/method.js';
import { methodPromptOf } from '../distill/method-prompt.js';
import { projectTermsOf } from '../distill/project-terms.js';
import { isCurrentRange } from '../distill/range.js';
import { sessionRecordOf } from '../distill/record.js';
import { methodBodyOf, reusedAssetIdsOf } from '../distill/request.js';
import { distillResultOf, isDiscarded, postedOutcomeOf, PRIVATE_PREVIEW_UNAVAILABLE } from '../distill/result.js';
import { withoutSecrets } from '../redact.js';
import { sessionOf } from '../session/state.js';
import { DISTILL_TIMEOUT_MS, DistillModelError, distillModelsFor, modelChainOf, usageSumOf } from './distill-model.js';
import { taskSessionId } from './turn-reports.js';

export { DISTILL_TIMEOUT_MS };
const WATCH_MS = 1_000;

/**
 * What one distillation of `range` reads: the gate's verdict (the person asking for it, `explicit`, waives the amount
 * of work), the record fitted to the Proxy's limit, the words only this project has, which no Gene may name, and the
 * prompt the model gets. Work the gate let through on experience alone keeps its checks too: the Proxy keeps only
 * the last run of the check a method cites, so a check that proves nothing about the method never reaches its Capsule.
 */
export function distillationOf(range, { explicit = false, focus = '' } = {}) {
  const gate = gateOf(range.turns, { needsAmount: !explicit });
  const session = sessionRecordOf(range);
  const terms = projectTermsOf(session);
  return { gate, session, terms, prompt: methodPromptOf({ record: session.record, focus, terms }) };
}

const entryOf = ({ status, title, by, reason, detail, terms, field, error }) => ({
  status, ...(title && { title }), ...(by && { by }), ...(reason && { reason }), ...(detail && { detail }), ...(terms && { terms }), ...(field && { field }), ...(error && { error }),
});

async function logged(ports, claimed, outcome) {
  const entry = { ...entryOf(outcome), session: taskSessionId(ports.identity, claimed.sessionId), trigger: claimed.trigger, at: ports.clock.now() };
  await ports.outcomes?.update((log) => withOutcome(log, entry));
  return outcome;
}

async function keptForCalibration(ports, claimed, { gate, session }) {
  const entry = corpusEntryOf({
    platform: ports.identity.agent, sessionId: taskSessionId(ports.identity, claimed.sessionId), trigger: claimed.trigger, range: claimed.range, gate, session, now: ports.clock.now(),
  });
  await ports.corpus?.update((corpus) => withCorpusEntry(corpus, entry));
}

const isCurrent = async ({ candidates }, { sessionId, range, exact }) => isCurrentRange(await candidates.read(), sessionId, range, { exact });

/**
 * The turn whose later correction would invalidate a draft of `range`: its last. One corrected already when the range
 * was read cannot be corrected again, and its correction mark does not concern the draft.
 */
function draftSourceOf(range) {
  const last = range.turns.at(-1);
  return { at: range.at, turn: last.turn, sessionEpoch: last.sessionEpoch ?? range.sessionEpoch, ...(last.correction && { sawCorrection: true }) };
}

/** Whether a correction of a turn `draft` was distilled from came after it was (see `draftSourceOf`). */
export async function draftWasCorrected({ draftCorrections }, draft) {
  const sources = draftSourcesOf(draft).filter((source) => !source.corrected && !source.sawCorrection);
  const marks = await Promise.all(sources.map(({ turn, sessionEpoch }) => draftCorrections.has(draft.sessionId, turn, sessionEpoch)));
  return marks.some(Boolean);
}

const isStale = async (ports, claimed) => !(await isCurrent(ports, claimed))
  || draftWasCorrected(ports, { sessionId: claimed.sessionId, sourceCandidate: draftSourceOf(claimed.range) });

// A correction may land between any two steps: the draft is written unconfirmed, the range checked again, and only
// then confirmed; a range that changed takes its draft back, and one it cannot take back stays unpublishable.
async function savedDraft(ports, claimed, result) {
  const draft = { ...result.draft, sourceCandidate: draftSourceOf(claimed.range) };
  const missed = (status) => ({ status, title: result.title });
  const written = await ports.drafts.update((list) => withDraft(list, { ...draft, pendingCandidateCheck: true }));
  if (await isCurrent(ports, claimed)) {
    if (!written) return missed('superseded');
    const confirmed = await ports.drafts.update((list) => withConfirmedDraft(list, draft));
    return confirmed ? { ...result, draft } : missed('draft_missing');
  }
  if (!written) return missed('dropped');
  try {
    await ports.drafts.update((list) => withoutCorrectedDraft(list, draft));
    return missed('dropped');
  } catch {
    return missed('cleanup_failed');
  }
}

// What the Proxy stored stands, though its draft is kept only while the work it read is current; any other answer for
// work that changed while it was asked for is discarded.
async function keptResult(ports, claimed, result) {
  if (result.status === 'stored') {
    if (result.draft) await savedDraft(ports, claimed, result);
    return result;
  }
  if (await isStale(ports, claimed)) return { status: 'dropped', title: result.title };
  return result.draft ? savedDraft(ports, claimed, result) : result;
}

// A session file that cannot be read costs the distillation its lineage, never the distillation itself.
async function reusedAssetIdsIn(ports, { sessionId, range }, session) {
  try {
    return reusedAssetIdsOf(sessionOf(await ports.sessions.read(sessionId)), { ...range, turns: session.turns });
  } catch {
    return [];
  }
}

// The range watch polls; a correction since the last look (while a method was logged, or during the
// previous request) must stop the next request before it is sent. The correction lock is held through dispatch only.
async function sentMethod(ports, claimed, body, { title, signal }) {
  const started = await ports.draftCorrections.withSession(claimed.sessionId, async () => (signal?.aborted || await isStale(ports, claimed)
    ? null : { response: ports.proxy.request('POST', '/conversation/distill', body, { timeoutMs: DISTILL_TIMEOUT_MS, signal }) }), signal);
  if (!started) return { status: 'dropped', title };
  const answer = await started.response;
  if (body.persist === false && answer?.data?.status === 'stored') return { status: 'failed', title, reason: PRIVATE_PREVIEW_UNAVAILABLE };
  const request = body.persist === false ? body : undefined;
  return keptResult(ports, claimed, distillResultOf(answer, { title, sessionId: claimed.sessionId, request }, ports.clock.now()));
}

/**
 * Each method in turn, sent alone, so the Proxy's duplicate check sees the methods sent before it. A method the Proxy
 * would refuse is refused here, without a request.
 */
async function posted(ports, claimed, { session, terms }, { methods, usage, signal }) {
  const reusedAssetIds = await reusedAssetIdsIn(ports, claimed, session);
  const model = claimed.range.model?.selection?.model;
  const fields = { platform: ports.identity.agent, ...(typeof model === 'string' && { model }), sessionId: taskSessionId(ports.identity, claimed.sessionId), trigger: claimed.trigger, session, reusedAssetIds, persist: ports.persistDistillationInProxy };
  const results = [];
  let unsentUsage = usage;
  for (const method of methods) {
    const title = methodTitleOf(method);
    const sendable = sendableOf(method, session.record, terms);
    if (sendable.status !== 'sendable') {
      results.push(await logged(ports, claimed, { ...sendable, title, by: 'plugin' }));
      continue;
    }
    const body = methodBodyOf({ ...fields, method: sendable.method, usage: unsentUsage });
    unsentUsage = null;
    const result = await sentMethod(ports, claimed, body, { title, signal });
    results.push(await logged(ports, claimed, result));
    if (isDiscarded(result) || result.reason === PRIVATE_PREVIEW_UNAVAILABLE) break;
  }
  return results;
}

const withUsage = (outcome, usage) => ({ ...outcome, ...(usage && { usage }) });

// The methods of an answer already read (see `methodsAnswerOf`): none declines the range, with the model's reason.
async function postedAnswer(ports, claimed, distillation, { answer, usage, signal }) {
  if (await isStale(ports, claimed)) return { status: 'dropped' };
  if (!answer.methods) return withUsage({ ...(await logged(ports, claimed, { status: 'failed', reason: 'unparsed', error: answer.problem })), status: 'unparsed' }, usage);
  if (answer.methods.length === 0) return withUsage(await logged(ports, claimed, { status: 'declined', reason: answer.reason ?? 'no method' }), usage);
  const results = await posted(ports, claimed, distillation, { methods: answer.methods, usage, signal });
  return withUsage(postedOutcomeOf(results), usage);
}

/**
 * Posts the methods a model wrote for `distillation` (a reply with none declines it, with the model's reason), each
 * normalized where it can be. Every outcome is logged.
 */
export const postedReply = (ports, claimed, distillation, { text, usage = null, signal }) =>
  postedAnswer(ports, claimed, distillation, { answer: methodsAnswerOf(text, distillation), usage, signal });

// A correction of a turn the model is reading makes its answer stale: the model call stops rather than finish it.
function watchRange(ports, claimed) {
  const controller = new AbortController();
  const timer = setInterval(async () => {
    try {
      if (await isStale(ports, claimed)) controller.abort();
    } catch {
      // Retry a failed read; the fresh check before posting must still succeed.
    }
  }, WATCH_MS);
  timer.unref?.();
  return { signal: controller.signal, stop: () => clearInterval(timer) };
}

// Blocked models park the range without a try: the person must sign in again or change the settings. A runtime bound
// to the session's account stays `blocked`, since an agent on another route must not write for it; any other is
// `unavailable`, which the agent in the session may write instead. A rate limit or any other failure counts a try.
async function failedModelOutcome(ports, claimed, error) {
  const failure = error instanceof DistillModelError ? error.failure : { kind: MODEL_ERROR.FAILED };
  const said = withoutSecrets(String(error?.message ?? error));
  if (failure.kind === MODEL_ERROR.BLOCKED) {
    return logged(ports, claimed, ports.model.capture ? { status: 'blocked', reason: failure.reason } : { status: 'unavailable', reason: failure.reason, error: said });
  }
  const reason = failure.kind === MODEL_ERROR.RATE_LIMITED ? 'rate_limited' : 'model_failed';
  const failed = await logged(ports, claimed, { status: 'failed', reason, error: said });
  return { ...failed, status: reason, ...(reason === 'rate_limited' && { retryAfterMs: failure.retryAfterMs }) };
}

async function asked(ports, claimed, ask, watched) {
  try {
    return { reply: await ask() };
  } catch (error) {
    if (watched.aborted) return { outcome: await logged(ports, claimed, { status: 'dropped' }) };
    if (ports.scheduler?.signal?.aborted) return { outcome: { status: 'stopped' } };
    return { outcome: await failedModelOutcome(ports, claimed, error) };
  }
}

// An answer no repair can use, or one whose Gene names this project, is asked for once more, naming what was wrong
// with it; a rewrite that holds no methods leaves the first answer's.
async function writtenAnswer(ports, claimed, chain, { prompt, terms }, watched) {
  const first = await asked(ports, claimed, () => chain.complete(prompt), watched);
  if (first.outcome) return first;
  const answer = methodsAnswerOf(first.reply.answer, { terms });
  if (!answer.problem) return { answer, usage: first.reply.usage ?? null };
  const again = await asked(ports, claimed, () => chain.complete(rewritePromptOf(prompt, first.reply.answer, answer.problem)), watched);
  if (again.outcome) return again;
  const rewritten = methodsAnswerOf(again.reply.answer, { terms });
  return { answer: rewritten.methods || !answer.methods ? rewritten : answer, usage: usageSumOf(first.reply.usage, again.reply.usage) };
}

// A model that captures the route each session used must not stand in the current route for a range that kept none.
async function withoutRoute(ports, claimed) {
  if (!ports.model.capture) return { status: 'no_model' };
  await logged(ports, claimed, { status: 'failed', reason: 'route_not_captured' });
  return { status: 'route_not_captured' };
}

/**
 * Distills a claimed range (`{ sessionId, range, trigger }`): below the gate there is no model call, only a logged
 * `below_threshold` (once per amount of work: a range held below it logs nothing again); otherwise the range is kept
 * for calibration, a distillation model writes key methods and each goes to the Proxy. `no_model`
 * when no model here can; `blocked` or `unavailable` when no distillation model can be used (see `failedModelOutcome`);
 * `dropped` when a turn it read was corrected meanwhile.
 */
export async function distillClaimed(ports, claimed, { focus = '', explicit = false } = {}) {
  if (await isStale(ports, claimed)) return { status: 'dropped' };
  const distillation = distillationOf(claimed.range, { explicit, focus });
  const { gate } = distillation;
  if (!gate.passed && claimed.range.held) return { status: 'below_threshold', reason: gate.reason, detail: gateDetailOf(gate) };
  await keptForCalibration(ports, claimed, distillation);
  if (!gate.passed) return logged(ports, claimed, { status: 'below_threshold', reason: gate.reason, detail: gateDetailOf(gate) });
  if (!ports.model) return { status: 'no_model' };
  if (!claimed.range.model) return withoutRoute(ports, claimed);
  const { models, error } = distillModelsFor(ports, claimed);
  if (error) return logged(ports, claimed, { status: 'blocked', reason: 'settings_invalid', error });
  const watch = watchRange(ports, claimed);
  const stopping = ports.scheduler?.signal;
  const signal = AbortSignal.any([watch.signal, ...(stopping ? [stopping] : [])]);
  try {
    const chain = modelChainOf(ports, models, signal);
    const { answer, usage, outcome } = await writtenAnswer(ports, claimed, chain, distillation, watch.signal);
    if (outcome) return outcome;
    if (stopping?.aborted) return { status: 'stopped' };
    if (watch.signal.aborted || !(await isCurrent(ports, claimed))) return logged(ports, claimed, { status: 'dropped' });
    return await postedAnswer(ports, claimed, distillation, { answer, usage, signal });
  } catch (error) {
    // The Proxy request carries the same signal: a correction or shutdown during it aborts the request.
    if (watch.signal.aborted) return { status: 'dropped' };
    if (stopping?.aborted) return { status: 'stopped' };
    throw error;
  } finally {
    watch.stop();
  }
}
