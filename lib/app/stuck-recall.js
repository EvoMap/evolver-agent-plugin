// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { recallRequestOf } from './recall-request.js';
import { reviewKey, reviewRequest } from './failure-review.js';
import { checkIdentityOf } from '../checks.js';
import { DIAGNOSTICS_OMITTED, failedRunnerCommandOf, hasRunnerMarker, observedBehaviorOf, runnerAssertionOf } from '../runner-assertion.js';
import { verificationExitOf } from '../verification.js';
import { recallStrategy } from '../recall.js';
import { listedIdsOf, sessionOf, withStuckQuery } from '../session/state.js';
import { changedFailure, languagesOf, stuckQueryOf } from '../stuck-query.js';
import { isCheckAttempt, isFailedCheck, TYPED_DIAGNOSTIC, turnRecordOf } from '../turn/record.js';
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
    if (check.output === DIAGNOSTICS_OMITTED || observedBehaviorOf(check) === null
      || (hasRunnerMarker(check.output) && (!failedRunnerCommandOf(check) || !runnerAssertionOf(check.output)))) break;
    streak.set(check.callId, check);
  }
  if (streak.size <= 2) return streak.size === 2;
  const firstLookup = [...streak.values()].at(-2);
  return session.stuckQueries.length === 1 && changedFailure(firstLookup.output, session.stuckQueries[0], note.output, query);
}

// A complete, task-specific discrepancy can justify a first local read. Neither
// a test name nor values copied from the expected/actual fields are evidence.
function witnessedMismatch(request, notes, note, query) {
  const checks = notes.filter(isCheckAttempt);
  if (!request || !note.callId || checks.at(-1)?.callId !== note.callId
    || checks.slice(0, -1).some(check => check.callId === note.callId || isFailedCheck(check))) return false;
  const output = request.context.failure_output;
  const assertion = runnerAssertionOf(output);
  if (assertion) return matchesTask(request.context.task, assertion.subject);
  if (!output || /(?:failures?|errors?)\s*[=:]\s*(?:[2-9]|\d{2,})|(?:[2-9]|\d{2,}) (?:failed|errors?)\b/iu.test(output)
    || (output.match(/^FAIL(?:ED)?:\s/gmu) ?? []).length > 1) return false;
  const rows = output.split('\n').map(line => line.trim()).filter(line => TYPED_DIAGNOSTIC.test(line));
  if (rows?.length !== 1 || !query.includes(rows[0])) return false;
  const mismatch = /^(.+?)\bexpected[:\s]+(.+?)[,\s]+(?:but\s+)?(?:got|received|actual)[:\s]+(.+)$/iu.exec(rows[0]);
  if (!mismatch || mismatch[2].trim() === mismatch[3].trim().replace(/\.$/u, '')) return false;
  return matchesTask(request.context.task, mismatch[1].split(':').slice(1).join(' '));
}

function matchesTask(task, subject) {
  const terms = text => new Set((text.toLowerCase().match(/\b[a-z]{3,}\b/gu) ?? [])
    .filter(word => !/^(?:failed|fail|tests?|errors?|assertion|values?|outputs?|results?|this|that|with|when|from|the|and|for|was|are|got|run)$/u.test(word))
    .map(term => term.replace(/(?<!s)s$/u, '')));
  const problem = task.split(/(?:^|[.!?]\s+)(?:run|execute|verify|edit|modify|test with|check with)\b/iu, 1)[0];
  const active = terms(problem.replace(/"[^"]*"|'[^']*'|\S*[/\\]\S*|\b[\w.-]+\.\w+\b/gu, ' '));
  return [...terms(subject.replace(/"[^"]*"|'[^']*'/gu, ' '))].filter(word => active.has(word)).length >= 2;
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
  const query = stuckQueryOf({ output: note.output, paths: record.paths, identifiers: record.identifiers, localOnly: repeatedLocal });
  if (!query) return '';
  const structured = hasRunnerMarker(query);
  const check = structured ? notes.findLast(isCheckAttempt) : note;
  if (structured && (!note.callId || check?.callId !== note.callId || check.command !== note.command
    || check.exit !== note.exit || !failedRunnerCommandOf(note))) return '';
  const observed = observedBehaviorOf(note);
  const saved = observedBehaviorOf(check);
  if (observed === null || saved === null || JSON.stringify(observed?.behavior) !== JSON.stringify(saved?.behavior)) return '';
  const request = repeatedLocal && reviewRequest(ports, session, query, check, record.paths);
  if (structured && !request) return '';
  const early = repeatedLocal && !repeatedFailure(notes, note, session, query);
  if (early && (!witnessedMismatch(request, notes, note, query) || session.stuckQueries.length)) return '';
  // Keep both normal retry slots available if the early probe misses.
  let slot = early ? 0 : await claimIndex(ports, sessionId, query, session);
  if (slot < 0) return '';
  const { request: proxyFetch, signal, cancel } = recallRequestOf(ports.proxy, { hubTimeoutMs: waitMs });
  let match;
  let localMiss = false;
  try {
    const recall = recallStrategy(proxyFetch, request?.text ?? query, {
      localOnly: repeatedLocal,
      runnerCheck: request?.runnerCheck,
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
  if (early) {
    if (!match?.candidate && !match?.ids?.length) return '';
    slot = await claimIndex(ports, sessionId, query, session);
    if (slot < 0) return '';
  }
  if (repeatedLocal && match && ((request && match.candidate) || (!structured && !early && localMiss && ports.settings?.failureHub === true))) {
    // Keep diagnostics out of process arguments. A worker rereads only the claimed query in this session generation.
    const { turn, sessionEpoch } = session;
    const failure = { slot, callId: note.callId };
    if (match.candidate) failure.review = await reviewKey(request, match.candidate);
    ports.scheduler.schedule(['recall:' + JSON.stringify({ sessionId, projectDir, turn, sessionEpoch, failure })]);
  }
  if (repeatedLocal && match?.ids?.length && (await ports.notes.read(sessionId, session)).findLast(isCheckAttempt)?.callId !== note.callId) return '';
  return booked(ports, sessionId, { turn: session.turn, sessionEpoch: session.sessionEpoch, match, onlyWhileOpen: true });
}
