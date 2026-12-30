// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { sessionOf } from '../session/state.js';
import { DIAGNOSTICS_OMITTED, failedRunnerCommandOf, hasRunnerMarker, observedBehaviorOf, runnerAssertionOf } from '../runner-assertion.js';

const belongsToOpenTurn = (session, turnId) => session.open && (!turnId || !session.turnId || turnId === session.turnId);

/**
 * Records what one tool call did (see lib/turn/record.js). A note of no open turn, or of another turn than the open
 * one (a late result of a turn already ended), is dropped: it is no evidence of the turn now running. Each note keeps
 * its turn, so one that raced past the check is still told apart when the turn ends.
 */
export async function toolFinished({ sessions, notes }, { sessionId, turnId = null, note }) {
  const session = sessionOf(await sessions.read(sessionId));
  if (!belongsToOpenTurn(session, turnId)) return;
  const origin = { turn: session.turn, turnId: session.turnId, sessionEpoch: session.sessionEpoch };
  // Store the observation separately from stdout. In particular, do not write
  // the raw expected and actual values to the hook's line-oriented log.
  const observation = observedBehaviorOf(note);
  if (observation !== undefined) {
    const { behavior, ...fields } = note;
    note = observation && note.kind === 'shell'
      ? { ...fields, output: observation.assertion?.normalized ?? observation.output, behavior: observation.behavior }
      : { ...fields, output: DIAGNOSTICS_OMITTED };
  } else if (hasRunnerMarker(note.output)) {
    // A standalone assertion carries the same private values as one paired with a contrast.
    const assertion = note.kind === 'shell' && failedRunnerCommandOf(note) && runnerAssertionOf(note.output);
    note = { ...note, output: assertion?.normalized ?? DIAGNOSTICS_OMITTED };
  }
  await notes.append(sessionId, { ...note, turnId: session.turnId }, origin);
  return origin;
}

/** Remembers a file's content before the open turn first edits it, for the next session's retention check. */
export async function beforeEdit({ sessions, baseline }, { sessionId, turnId = null, file }) {
  const session = sessionOf(await sessions.read(sessionId));
  if (!belongsToOpenTurn(session, turnId)) return;
  await baseline.remember(sessionId, file, session.turnId, { turn: session.turn, sessionEpoch: session.sessionEpoch });
}
