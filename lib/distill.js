// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Without a host verifier the Proxy answers a draft and stores nothing, so the
// draft's Gene and Capsule are what the person later publishes or discards.
export function draftOf(result, { title, sessionId, request }, now) {
  const gene = result?.gene;
  const capsule = result?.capsule;
  if (result?.ok !== true || result.quality?.ok !== true || !result.distill_id || !gene?.asset_id || !capsule?.asset_id) return null;
  return {
    id: String(result.distill_id),
    title,
    summary: String(capsule.summary ?? gene.summary ?? ''),
    signals: Array.isArray(result.signals) ? result.signals : [],
    score: result.quality?.score ?? null,
    assets: [gene, capsule, ...(result.event ? [result.event] : [])],
    ...(typeof result.publishable === 'boolean' && { publishable: result.publishable }),
    ...(result.publish_receipt && { publish_receipt: result.publish_receipt }),
    ...(request && { request }),
    sessionId,
    createdAt: now,
  };
}

export function skipReasonOf(result) {
  if (result?.ok !== true) return String(result?.reason ?? 'skipped');
  if (result.quality?.ok !== true) return String(result.quality?.reason ?? 'quality_gate');
  return 'incomplete_draft';
}

export function withDraft(drafts, draft) {
  const list = Array.isArray(drafts) ? drafts : [];
  const index = list.findIndex((existing) => existing.id === draft.id);
  const existing = list[index];
  const saved = draftSourcesOf(existing).at(-1);
  const incoming = draftSourcesOf(draft).at(-1);
  if (saved && incoming) {
    // Candidate order, not reply time, decides which draft can replace the other.
    const sameSession = existing.sessionId === draft.sessionId && saved.sessionEpoch === incoming.sessionEpoch;
    const savedAt = existing.sourceRange?.changedAt ?? saved.at;
    const incomingAt = draft.sourceRange?.changedAt ?? incoming.at;
    const newer = sameSession && saved.turn !== incoming.turn
      ? saved.turn > incoming.turn
      : savedAt > incomingAt || (!sameSession && savedAt === incomingAt);
    if (newer) return undefined;
  }
  const kept = list.filter((existing) => existing.id !== draft.id);
  kept.splice(index < 0 ? kept.length : index, 0, draft);
  return kept;
}

export function draftSourcesOf(draft) {
  const sources = draft?.sourceRange ? draft.sourceRange.turns : draft?.sourceCandidate ? [draft.sourceCandidate] : [];
  return Array.isArray(sources) && sources.every((source) => Number.isSafeInteger(source?.turn)) ? sources : [];
}

export function sameDraftSource(draft, reference) {
  if (draft.id !== reference.id || draft.sessionId !== reference.sessionId) return false;
  if (draft.sourceRange || reference.sourceRange) {
    return Boolean(draft.sourceRange && reference.sourceRange)
      && draft.sourceRange.at === reference.sourceRange.at && draft.sourceRange.changedAt === reference.sourceRange.changedAt
      && JSON.stringify(draftSourcesOf(draft)) === JSON.stringify(draftSourcesOf(reference));
  }
  return draft.sourceCandidate?.at === reference.sourceCandidate?.at
    && draft.sourceCandidate?.turn === reference.sourceCandidate?.turn
    && draft.sourceCandidate?.sessionEpoch === reference.sourceCandidate?.sessionEpoch;
}

export function withConfirmedDraft(drafts, draft) {
  if (!Array.isArray(drafts)) return undefined;
  const pending = drafts.find((row) => row.pendingCandidateCheck && sameDraftSource(row, draft));
  return pending ? drafts.map((row) => row === pending ? draft : row) : undefined;
}

export function withoutCorrectedDraft(drafts, corrected) {
  if (!Array.isArray(drafts)) return undefined;
  const isCorrected = (draft) => sameDraftSource(draft, corrected);
  if (!drafts.some(isCorrected)) return undefined;
  return drafts.filter((draft) => !isCorrected(draft));
}

export function withoutDraftsForTurn(drafts, sessionId, turn, sessionEpoch) {
  if (!Array.isArray(drafts)) return undefined;
  const kept = drafts.filter((draft) => draft.sessionId !== sessionId
    || !draftSourcesOf(draft).some((source) => source.turn === turn && source.sessionEpoch === sessionEpoch));
  return kept.length === drafts.length ? undefined : kept;
}

export function withoutDraft(drafts, id) {
  return (Array.isArray(drafts) ? drafts : []).filter((draft) => draft.id !== id);
}

export function withStoredDraft(drafts, draft, stored) {
  const snapshot = JSON.stringify(draft);
  return drafts.map((row) => JSON.stringify(row) === snapshot ? stored : row);
}

// A same-id replacement saved while the Proxy was answering differs from the submitted snapshot and stays.
export function withoutSubmittedDraft(drafts, submitted) {
  const snapshot = JSON.stringify(submitted);
  const kept = drafts.filter((draft) => draft.id !== submitted.id || JSON.stringify(draft) !== snapshot);
  return kept.length < drafts.length ? kept : undefined;
}

// A whole id names its draft; else `1` names the first listed one, and anything else is matched as an id prefix.
export function draftNamed(drafts, selector) {
  const wanted = String(selector ?? '').trim();
  if (!wanted) return null;
  const list = Array.isArray(drafts) ? drafts : [];
  const exact = list.find((draft) => draft.id === wanted);
  if (exact) return exact;
  if (/^\d+$/.test(wanted)) return list[Number(wanted) - 1] ?? null;
  const matches = list.filter((draft) => draft.id.startsWith(wanted));
  return matches.length === 1 ? matches[0] : null;
}

const isBoundToReceipt = (draft) => draft.publishable !== false && Boolean(draft.publish_receipt);

export function submitRequestOf(draft) {
  const request_id = `evolver-agent-plugin.draft.${draft.id}`.slice(0, 128);
  if (!isBoundToReceipt(draft)) return { method: 'POST', path: '/asset/submit-candidate', body: { assets: draft.assets, request_id } };
  return { method: 'POST', path: '/asset/submit', body: { assets: draft.assets, publish_receipt: draft.publish_receipt, request_id } };
}

export function draftsListText(drafts) {
  const list = Array.isArray(drafts) ? drafts : [];
  if (list.length === 0) return 'No distilled drafts are waiting.';
  const lines = list.map((draft, index) => `${index + 1}. ${draft.title} (${draft.id.slice(0, 12)}) — ${draft.summary}`);
  return [
    `${list.length} distilled draft${list.length === 1 ? '' : 's'} waiting for review:`,
    ...lines,
    'Publish one to the EvoMap Hub with `/evolver-drafts publish <number>`, or drop it with `/evolver-drafts discard <number>`.',
  ].join('\n');
}
