// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { recallRequestOf } from './recall-request.js';
import { reviewKey, reviewRequest } from './failure-review.js';
import { checkIdentityOf } from '../checks.js';
import { verificationExitOf } from '../verification.js';
import { recallStrategy } from '../recall.js';
import { listedIdsOf, sessionOf, withStuckQuery } from '../session/state.js';
import { changedFailure, languagesOf, stuckQueryOf } from '../stuck-query.js';
import { isCheckAttempt, isFailedCheck, turnRecordOf } from '../turn/record.js';
import { booked, CLOSING, rememberWithheld } from './prompt.js';

const belongsToOpenTurn = (session, turnId) => session.open && (!turnId || !session.turnId || turnId === session.turnId);

async function claimIndex({ sessions }, sessionId, query, { turn, sessionEpoch }) {
  const next = await sessions.update(sessionId, (stored) => {
    if (stored.sessionEpoch !== sessionEpoch) return;
    return withStuckQuery(sessionOf(stored), query, turn);
  });
  return next ? next.stuckQueries.length - 1 : -1;
}

// Compare complete commands before turnRecordOf truncates them. One replayed hook is still only one run.
function repeatedFailure(notes, note, session, query) {
  const checks = notes.filter(isCheckAttempt);
  if (!note.callId || checks.at(-1)?.callId !== note.callId) return false;
  if (checks.slice(0, -1).some(check => check.callId === note.callId && !check.running)) return false;
  const identity = checkIdentityOf(note.command);
  const streak = new Map();
  for (const check of checks.reverse()) {
    if (streak.has(check.callId)) continue;
    // A successful check may print an expected assertion or a compiler diagnostic.
    if (!check.callId || verificationExitOf(check.command, check.exit) === 0
      || !isFailedCheck(check) || checkIdentityOf(check.command) !== identity) break;
    streak.set(check.callId, check);
  }
  if (streak.size <= 2) return streak.size === 2;
  const firstLookup = [...streak.values()].at(-2);
  return session.stuckQueries.length === 1 && changedFailure(firstLookup.output, session.stuckQueries[0], note.output, query);
}

function contextOf(session, paths) {
  const language = languagesOf(paths);
  return { ...(session.task && { task: session.task }), trigger: 'check_failed', ...(language.length > 0 && { language }) };
}

/**
 * A failed check is where the agent most needs a fact it lacks, and its output names the problem far better than the
 * prompt's opening: the open turn recalls once per distinct failure, two at most, with a query built from that output
 * and what the turn touched (lib/stuck-query.js), the session's task beside it. Answers the strategy to add to the
 * failed call's result, booked into the turn, or '' when none lands within `waitMs`; a slower one is dropped, since
 * the agent has moved on by then.
 */
export async function recallWhenStuck(ports, { sessionId, turnId = null, note, projectDir = null, waitMs, origin, repeatedLocal = false }) {
  if (ports.settings?.recall === false || !isFailedCheck(note)) return '';
  const session = sessionOf(await ports.sessions.read(sessionId));
  if (!belongsToOpenTurn(session, turnId) || session.isCommand) return '';
  if (origin && (session.turn !== origin.turn || session.sessionEpoch !== origin.sessionEpoch)) return '';
  const notes = await ports.notes.read(sessionId, session);
  const record = turnRecordOf(notes);
  const query = stuckQueryOf({ output: note.output, paths: record.paths, identifiers: record.identifiers });
  if (!query || (repeatedLocal && !repeatedFailure(notes, note, session, query))) return '';
  const slot = await claimIndex(ports, sessionId, query, session);
  if (slot < 0) return '';
  const { request: proxyFetch, signal, cancel } = recallRequestOf(ports.proxy, { hubTimeoutMs: waitMs });
  let match;
  let localMiss = false;
  const request = repeatedLocal && reviewRequest(ports, session, query, note, record.paths);
  try {
    const recall = recallStrategy(proxyFetch, request?.text ?? query, {
      localOnly: repeatedLocal,
      onTrace: trace => { localMiss = trace.outcome === 'skipped' && trace.recalled === 0; },
      context: request?.context ?? contextOf(session, record.paths),
      projectDir,
      listedIds: listedIdsOf(session),
      onWithheld: rememberWithheld(ports, sessionId, session.turn, session.sessionEpoch),
      closingOf: () => CLOSING,
    });
    match = await Promise.race([recall, ports.clock.sleep(waitMs, signal).then(() => null)]);
  } finally {
    cancel();
  }
  if (repeatedLocal && match && ((request && match.candidate) || (localMiss && ports.settings?.failureHub === true))) {
    // Keep diagnostics out of process arguments. A worker rereads only the claimed query in this session generation.
    const { turn, sessionEpoch } = session;
    const failure = { slot, callId: note.callId };
    if (match.candidate) failure.review = await reviewKey(request, match.candidate);
    ports.scheduler.schedule(['recall:' + JSON.stringify({ sessionId, projectDir, turn, sessionEpoch, failure })]);
  }
  if (repeatedLocal && match?.ids?.length && (await ports.notes.read(sessionId, session)).findLast(isCheckAttempt)?.callId !== note.callId) return '';
  return booked(ports, sessionId, { turn: session.turn, sessionEpoch: session.sessionEpoch, match, onlyWhileOpen: true });
}
