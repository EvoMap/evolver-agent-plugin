// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { METHOD_VERSION } from './method-prompt.js';
import { DIFF_OMITTED } from './project-diff.js';
import { PROXY_BODY_MAX_BYTES } from './record.js';

const bytesOf = (value) => new TextEncoder().encode(JSON.stringify(value)).length;

const ASSET_ID = /^sha256:[0-9a-f]{64}$/;
const MAX_REUSED_ASSET_IDS = 20;

/**
 * The assets the session's injection ledger booked into the turns `range` covers, in the order they were injected, at
 * most 20, for the Proxy to record what the distilled work reused. A turn of another session epoch (a session file
 * started over) is another turn, whatever its number.
 */
export function reusedAssetIdsOf({ injected = {}, sessionEpoch }, range) {
  const epochOf = (turn) => turn.sessionEpoch ?? range.sessionEpoch;
  const isSessionTurn = (turn) => sessionEpoch === undefined || epochOf(turn) === undefined || epochOf(turn) === sessionEpoch;
  const turns = new Set(range.turns.filter(isSessionTurn).map(({ turn }) => turn));
  return Object.entries(injected)
    .filter(([assetId, entry]) => ASSET_ID.test(assetId) && !entry?.unused && turns.has(entry?.turn))
    .sort(([, left], [, right]) => left.turn - right.turn || (left.injectedAt ?? 0) - (right.injectedAt ?? 0))
    .slice(0, MAX_REUSED_ASSET_IDS)
    .map(([assetId]) => assetId);
}

// The record is fitted before the model reads it; a method long enough to push the body over still gets through by
// losing the diff, then the diff lines, which come last so no other line's number changes.
function withinBodyLimit(body) {
  if (bytesOf(body) <= PROXY_BODY_MAX_BYTES) return body;
  const withoutDiff = typeof body.project?.diff === 'string' ? { ...body, project: { diff_omitted: DIFF_OMITTED.TOO_LARGE } } : body;
  if (bytesOf(withoutDiff) <= PROXY_BODY_MAX_BYTES) return withoutDiff;
  return { ...withoutDiff, record: withoutDiff.record.filter((line) => line.kind !== 'diff') };
}

/**
 * The `POST /conversation/distill` body of one key method, on the record it was drawn from (see
 * lib/distill/record.js); the Proxy takes the capsule's check as the validation to observe. `reusedAssetIds` names
 * what the distilled work reused; `usage`, what the model call that wrote the methods cost, rides the first method
 * sent; `model`, the model the session's own route ran on. A Proxy ignores any of these when it does not read it.
 */
export function methodBodyOf({ platform, model = null, sessionId, trigger, session, method, usage = null, persist = true, reusedAssetIds = [] }) {
  const { gene, capsule } = method;
  return withinBodyLimit({
    platform,
    ...(model && { model }),
    session_id: sessionId,
    trigger,
    ir_version: METHOD_VERSION,
    method: { gene, capsule },
    record: session.record,
    user_prompt: session.userPrompt,
    final_answer: session.finalAnswer,
    execution: { trace: session.trace },
    ...(session.project && { project: session.project }),
    ...(session.projectDir && { project_dir: session.projectDir }),
    ...(reusedAssetIds.length > 0 && { reused_asset_ids: reusedAssetIds }),
    persist,
    publish: false,
    ...(usage && { distill_usage: usage }),
  });
}
