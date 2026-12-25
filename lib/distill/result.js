// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { draftOf, skipReasonOf } from '../distill.js';

const SETTLED = new Set(['stored', 'drafted', 'rejected', 'declined', 'below_threshold', 'superseded', 'route_not_captured']);
const MODEL_FAILURES = new Set(['no_model', 'model_failed', 'rate_limited', 'unavailable', 'unparsed']);
const PARKED = new Set(['blocked', 'unavailable']);
export const PRIVATE_PREVIEW_UNAVAILABLE = 'private_preview_unavailable';

function rejectionOf(data) {
  const quality = data?.quality;
  if (quality?.ok !== false) return { reason: skipReasonOf(data) };
  return {
    reason: String(quality.reason ?? 'quality_gate'),
    ...(Array.isArray(quality.terms) && quality.terms.length > 0 && { terms: quality.terms.map(String) }),
    ...(quality.field && { field: String(quality.field) }),
  };
}

/**
 * What the Proxy did with one method: `stored`, with the draft the person can offer the Hub's trial; `drafted` when it answers the Gene and Capsule as a draft, without a host
 * verifier to store them (the person publishes or discards it later); `rejected`, with the typed reason and the
 * offending terms, when its quality gate or intake refused it, which sending again would not change; `failed` when it
 * could not be reached.
 */
export function distillResultOf(result, { title, sessionId, request }, now) {
  if (!result?.ok) return { status: 'failed', title, reason: 'proxy_unreachable', error: String(result?.error) };
  const draft = draftOf(result.data, { title, sessionId, request }, now);
  if (result.data?.status === 'stored') return { status: 'stored', title, data: result.data, ...(draft && { draft }) };
  return draft ? { status: 'drafted', title, draft } : { status: 'rejected', by: 'proxy', title, ...rejectionOf(result.data) };
}

// A stored Gene stands whatever happened to the rest; a discarded answer leaves its range for the next distillation.
const PRECEDENCE = ['stored', 'cleanup_failed', 'dropped', 'draft_missing', 'drafted', 'superseded', 'rejected', 'failed'];
const DISCARDED = new Set(['dropped', 'cleanup_failed', 'draft_missing']);

/** A broken private preview fails the batch; otherwise use the first status of PRECEDENCE among the methods' results. */
export function postedOutcomeOf(results) {
  if (results.some(({ status, reason }) => status === 'failed' && reason === PRIVATE_PREVIEW_UNAVAILABLE)) return { status: 'failed', results };
  const status = PRECEDENCE.find((candidate) => results.some((result) => result.status === candidate)) ?? 'failed';
  return { status, results };
}

/** Whether every method of the reply failed the local shape check, so trying again cannot resend a method the Proxy already received. */
export function isSchemaRejection(outcome) {
  return outcome?.status === 'rejected' && outcome.results?.length > 0
    && outcome.results.every(({ by, reason }) => by === 'plugin' && reason === 'ir_invalid');
}

/** Whether a distillation is finished with: kept, refused for good, judged not worth a Gene, or below the threshold. */
export const isSettled = (outcome) => SETTLED.has(outcome?.status) && !isSchemaRejection(outcome);

/** Whether what a distillation wrote did not survive: a turn it read was corrected meanwhile, or its draft went. */
export const isDiscarded = (outcome) => DISCARDED.has(outcome?.status);

/** Whether the model, not the Proxy, kept the range from being distilled: the agent's own model can still. */
export const needsAgentModel = (outcome) => MODEL_FAILURES.has(outcome?.status);

/** Whether no distillation model can be used until the person acts, which parks the range without costing a try. */
export const isParked = (outcome) => PARKED.has(outcome?.status);
