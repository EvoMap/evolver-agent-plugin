// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { candidatesOf, choiceOf, choicePromptOf, isAssessedIn, isBodyShownIn, offeredBodyOf, offerTextOf } from '../asset-choice.js';
import { isPrivateHubOf } from '../proxy-status.js';
import { hasSteps, proxyData, recalledAssets, strategyTextOf } from '../recall.js';
import { closingAssessmentOf } from '../self-assessment.js';
import { ownsOpenTurn, sessionOf, withInjection } from '../session/state.js';

const STATUS_TIMEOUT_MS = 1_500;
const CHOICE_TIMEOUT_MS = 12_000;
const SAVE_TIMEOUT_MS = 20_000;
export const SAVE_OFFERS_TASK = 'offers';
export const OFFER_BY = Object.freeze({ FILE: 'file', TOOL: 'tool' });

// The public Hub's recall brings whole assets, so only a recall that brought a mere summary has to ask.
const isOnPrivateHub = async ({ proxy }, assets) => {
  if (assets.every(hasSteps)) return false;
  const status = await proxy.request('GET', '/proxy/status', undefined, { timeoutMs: STATUS_TIMEOUT_MS });
  return Boolean(status?.ok) && isPrivateHubOf(status.data);
};

// A recall on a PrivateHub answers summaries only; the steps come with a fetch by id. An asset the Proxy found on this
// machine is whole already, and the Hub may not know it. Each id is asked for on its own, since the Proxy fails a request
// whole when the Hub refuses one of its ids.
async function strategyTextsOf(proxyFetch, candidates, closingOf) {
  const textOf = ({ id, isUnreviewed }, asset) => strategyTextOf(asset, { closing: closingOf(id), isUnreviewed });
  const missing = candidates.filter((candidate) => !textOf(candidate, candidate.asset));
  const fetched = (await Promise.all(missing.map(async ({ id }) =>
    recalledAssets(await proxyData(proxyFetch, { method: 'POST', path: '/asset/fetch', body: { asset_ids: [id] } }))))).flat();
  const byId = new Map(fetched.map((asset) => [asset.asset_id, asset]));
  return new Map(candidates.map((candidate) => [candidate.id, textOf(candidate, byId.get(candidate.id) ?? candidate.asset)]));
}

async function modelChoice({ model }, choiceModel, asked, signal) {
  try {
    const { answer } = await model.complete(choiceModel, choicePromptOf(asked), AbortSignal.any([AbortSignal.timeout(CHOICE_TIMEOUT_MS), signal]));
    return choiceOf(answer, asked.candidates);
  } catch {
    return null;
  }
}

const eligibleOf = (candidates) => ({ eligible: candidates.length });

async function chosenByModel(ports, choiceModel, { text, context, candidates, closingOf, proxyFetch, signal }) {
  const choice = await modelChoice(ports, choiceModel, { text, context, candidates }, signal);
  if (!choice) return { match: null, trace: { outcome: 'undecided', ...eligibleOf(candidates) } };
  const { candidate, reason } = choice;
  if (!candidate) return { match: null, trace: { outcome: 'declined', reason, ...eligibleOf(candidates) } };
  const strategy = (await strategyTextsOf(proxyFetch, [candidate], closingOf)).get(candidate.id);
  const trace = { name: candidate.name, reason, ...eligibleOf(candidates) };
  if (!strategy) return { match: null, trace: { outcome: 'without_steps', ...trace } };
  return { match: { ids: [candidate.id], name: candidate.name, text: strategy }, trace: { outcome: 'injected', kind: 'chosen', ...trace } };
}

const offerMatchOf = (candidates, text) => ({ ids: [], offered: candidates.map(({ id }) => id), text });
const offeredTraceOf = (candidates) => ({ outcome: 'offered', ...eligibleOf(candidates) });
const NOTHING_TO_OFFER = Object.freeze({ match: null, trace: { outcome: 'skipped', eligible: 1 } });

function offeredByTool({ candidates }) {
  const text = offerTextOf(candidates, { whereOf: ({ id }) => id, how: 'call evolver_search with its sha256 id as the query' });
  return { match: offerMatchOf(candidates, text), trace: offeredTraceOf(candidates) };
}

const LANDING_NOTE = 'The files are still being fetched: if one is missing, read it again a few seconds later.';

// Hub fetches vary by seconds. Bodies that miss the prompt are saved in the background, for the agent to find by the time
// it opens one, rather than costing the turn its whole list.
function offeredAhead({ offers, scheduler }, candidates) {
  scheduler.schedule([`${SAVE_OFFERS_TASK}:${JSON.stringify(candidates.map(({ id, isUnreviewed }) => ({ asset_id: id, candidate: isUnreviewed })))}`]);
  const text = `${offerTextOf(candidates, { whereOf: ({ id }) => offers.where(id), how: 'read its file' })}\n${LANDING_NOTE}`;
  return { match: offerMatchOf(candidates, text), trace: offeredTraceOf(candidates) };
}

const savedBodiesOf = (offers, candidates, strategies) =>
  offers.save(candidates.map(({ id }) => ({ id, text: offeredBodyOf(id, strategies.get(id)) })));

/** Fetches and saves the bodies of candidates offered before they had landed, `assets` as `offeredAhead` scheduled them. */
export async function saveOffers(ports, { assets, closing }) {
  if (ports.settings?.recall === false) return;
  const proxyFetch = (method, path, body) => ports.proxy.request(method, path, body, { timeoutMs: SAVE_TIMEOUT_MS });
  const candidates = candidatesOf(assets, new Set());
  const strategies = await strategyTextsOf(proxyFetch, candidates, () => closing);
  await savedBodiesOf(ports.offers, candidates.filter(({ id }) => strategies.get(id)), strategies);
}

async function offeredAsFiles(ports, { candidates, closingOf, proxyFetch, cutoff }) {
  const { offers } = ports;
  const fetching = strategyTextsOf(proxyFetch, candidates, closingOf);
  const strategies = await (cutoff ? Promise.race([fetching, cutoff.then(() => null)]) : fetching);
  if (!strategies) return offeredAhead(ports, candidates);
  const usable = candidates.filter(({ id }) => strategies.get(id));
  if (usable.length === 0) return NOTHING_TO_OFFER;
  const isSaved = await savedBodiesOf(offers, usable, strategies).then(() => true, () => false);
  if (!isSaved) return NOTHING_TO_OFFER;
  const text = offerTextOf(usable, { whereOf: ({ id }) => offers.where(id), how: 'read its file' });
  return { match: offerMatchOf(usable, text), trace: offeredTraceOf(usable) };
}

async function firstUsable({ candidates, closingOf, proxyFetch }) {
  const strategies = await strategyTextsOf(proxyFetch, candidates, closingOf);
  const best = candidates.find(({ id }) => strategies.get(id));
  if (!best) return NOTHING_TO_OFFER;
  return { match: { ids: [best.id], name: best.name, text: strategies.get(best.id) }, trace: { outcome: 'injected', name: best.name, ...eligibleOf(candidates) } };
}

/**
 * How a recall on a PrivateHub is decided, for `recallStrategy`'s `decide`: a PrivateHub ranks by words and leaves the
 * judgement to the agent's side, where the public Hub's own model has judged already, so there it answers null and the
 * recall goes on as before. With `choiceModel`, that model picks one candidate or none and only its steps are fetched;
 * else the candidates are offered for the agent to open. `takesBest` takes the Hub's first one with steps, for a
 * person's own search. Candidates whose bodies have not landed at `cutoff` are offered ahead of them.
 */
export function recallDecisionOf(ports, { choiceModel = null, signal, cutoff = null, takesBest = false }) {
  return async ({ assets, listedIds, ...asked }) => {
    if (!(await isOnPrivateHub(ports, assets))) return null;
    const candidates = candidatesOf(assets, listedIds);
    if (candidates.length === 0) return { match: null, trace: { outcome: 'skipped', eligible: 0 } };
    const at = { ...asked, candidates, signal, cutoff };
    if (takesBest) return firstUsable(at);
    if (choiceModel && ports.model) return chosenByModel(ports, choiceModel, at);
    return ports.offers.by === OFFER_BY.TOOL ? offeredByTool(at) : offeredAsFiles(ports, at);
  };
}

/** One asset's steps by its id, as a match a command can adopt, or null when the Hub has none for it. */
export async function strategyById(proxyFetch, assetId, closing) {
  const candidates = candidatesOf([{ asset_id: assetId }], new Set());
  const text = (await strategyTextsOf(proxyFetch, candidates, () => closing)).get(assetId);
  return text ? { ids: [assetId], text } : null;
}

// Booking what the agent opened is bookkeeping: a store that fails here must cost neither the tool result's answer nor
// the reports of the turn. `isCurrent` is asked again under the write, since reading a body lets another turn open.
async function adoptOffers({ sessions, offers, clock }, sessionId, { turn, isTaken, isCurrent }) {
  try {
    const session = sessionOf(await sessions.read(sessionId));
    for (const assetId of session.offered.filter((id) => !session.injected[id] && isTaken(id))) {
      const text = await offers.read(assetId);
      if (!text) continue;
      await sessions.update(sessionId, (stored) => {
        const current = sessionOf(stored);
        return isCurrent(current) ? withInjection(current, { ids: [assetId], text }, turn, clock.now()).next : undefined;
      });
    }
  } catch {
  }
}

/** Books each offered asset whose body a tool's result shows (`seen()`, its payload as text) into the open turn. */
export async function adoptOpenedOffers(ports, { sessionId, turnId = null, seen }) {
  const stored = await ports.sessions.read(sessionId).catch(() => null);
  const session = sessionOf(stored);
  const isOpenTurn = session.open && (!turnId || !session.turnId || turnId === session.turnId);
  if (!isOpenTurn || session.offered.length === 0) return;
  const text = seen();
  await adoptOffers(ports, sessionId, {
    turn: session.turn,
    isTaken: (id) => isBodyShownIn(text, id),
    isCurrent: (current) => ownsOpenTurn(current, session),
  });
}

/** Books the offered asset the answer closing `opened` judges, for a host whose tool results the plugin does not see. */
export async function adoptAssessedOffer(ports, { sessionId, opened, answer }) {
  if (!closingAssessmentOf(answer)) return;
  await adoptOffers(ports, sessionId, {
    turn: opened.turn,
    isTaken: (id) => isAssessedIn(answer, id),
    isCurrent: (current) => current.sessionEpoch === opened.sessionEpoch,
  });
}
