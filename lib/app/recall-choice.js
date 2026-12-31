// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { candidatesOf, choiceOf, choicePromptOf, isAssessedIn, isBodyShownIn, offeredBodyOf, offerTextOf } from '../asset-choice.js';
import { isPrivateHubOf } from '../proxy-status.js';
import { hasSteps, proxyData, recalledAssets, strategyTextOf } from '../recall.js';
import { closingAssessmentOf } from '../self-assessment.js';
import { sessionOf, withInjection } from '../session/state.js';

const STATUS_TIMEOUT_MS = 1_500;
const CHOICE_TIMEOUT_MS = 12_000;
export const OFFER_BY = Object.freeze({ FILE: 'file', TOOL: 'tool' });

// The public Hub's recall brings whole assets, so only a recall that brought a mere summary has to ask.
const isOnPrivateHub = async ({ proxy }, assets) => {
  if (assets.every(hasSteps)) return false;
  const status = await proxy.request('GET', '/proxy/status', undefined, { timeoutMs: STATUS_TIMEOUT_MS });
  return Boolean(status?.ok) && isPrivateHubOf(status.data);
};

// A recall on a PrivateHub answers summaries only; the steps come with a fetch by id. An asset the Proxy found on this
// machine is whole already, and the Hub may not know it.
async function strategyTextsOf(proxyFetch, candidates, closingOf) {
  const textOf = ({ id, isUnreviewed }, asset) => strategyTextOf(asset, { closing: closingOf(id), isUnreviewed });
  const missing = candidates.filter((candidate) => !textOf(candidate, candidate.asset));
  const fetched = missing.length > 0
    ? recalledAssets(await proxyData(proxyFetch, { method: 'POST', path: '/asset/fetch', body: { asset_ids: missing.map(({ id }) => id) } })) : [];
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

async function offeredAsFiles({ offers }, { candidates, closingOf, proxyFetch }) {
  const strategies = await strategyTextsOf(proxyFetch, candidates, closingOf);
  const usable = candidates.filter(({ id }) => strategies.get(id));
  if (usable.length === 0) return NOTHING_TO_OFFER;
  const files = await offers.save(usable.map(({ id }) => ({ id, text: offeredBodyOf(id, strategies.get(id)) })));
  const text = offerTextOf(usable, { whereOf: ({ id }) => files.get(id), how: 'read its file' });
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
 * person's own search.
 */
export function recallDecisionOf(ports, { choiceModel = null, signal, takesBest = false }) {
  return async ({ assets, listedIds, ...asked }) => {
    if (!(await isOnPrivateHub(ports, assets))) return null;
    const candidates = candidatesOf(assets, listedIds);
    if (candidates.length === 0) return { match: null, trace: { outcome: 'skipped', eligible: 0 } };
    const at = { ...asked, candidates, signal };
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

async function adoptOffers({ sessions, offers, clock }, sessionId, { turn, isTaken }) {
  const session = sessionOf(await sessions.read(sessionId));
  for (const assetId of session.offered.filter((id) => !session.injected[id] && isTaken(id))) {
    const text = await offers.read(assetId);
    if (text) await sessions.update(sessionId, (stored) => withInjection(sessionOf(stored), { ids: [assetId], text }, turn ?? session.turn, clock.now()).next);
  }
}

/** Books each offered asset whose body a tool's result shows (`seen()`, its payload as text) into the open turn. */
export async function adoptOpenedOffers(ports, { sessionId, turnId = null, seen }) {
  const session = sessionOf(await ports.sessions.read(sessionId));
  const isOpenTurn = session.open && (!turnId || !session.turnId || turnId === session.turnId);
  if (!isOpenTurn || session.offered.length === 0) return;
  const text = seen();
  await adoptOffers(ports, sessionId, { turn: session.turn, isTaken: (id) => isBodyShownIn(text, id) });
}

/** Books the offered asset the answer's closing line judges, for a host whose tool results the plugin does not see. */
export async function adoptAssessedOffer(ports, { sessionId, turn, answer }) {
  if (!closingAssessmentOf(answer)) return;
  await adoptOffers(ports, sessionId, { turn, isTaken: (id) => isAssessedIn(answer, id) });
}
