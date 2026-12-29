// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { draftNamed, draftOf, draftSourcesOf, draftsListText, skipReasonOf, submitRequestOf, withoutDraft, withoutSubmittedDraft, withStoredDraft } from '../../distill.js';
import { draftWasCorrected } from '../distill-session.js';
import { failure, success } from './result.js';

const USAGE = 'Usage: /evolver-drafts [publish|discard <number>]';

async function discard({ drafts }, draft) {
  await drafts.update((list) => withoutDraft(list, draft.id));
  return success(`Discarded "${draft.title}".`);
}

const invalidatedDraft = (draft) => failure(`"${draft.title}" was invalidated by a correction and cannot be published. You can discard it.`);

async function publicationBlock(ports, draft) {
  if (await draftWasCorrected(ports, draft)) return invalidatedDraft(draft);
  if (draft.pendingCandidateCheck || ((draft.sourceRange || draft.sourceCandidate) && draftSourcesOf(draft).length === 0)) {
    return failure(`"${draft.title}" was not confirmed by distillation and cannot be published. You can discard it.`);
  }
  return null;
}

// Hold the correction lock through dispatch only. Wrap the request promise so the lock never waits for HTTP.
async function dispatched(ports, draft, request, signal) {
  const dispatch = () => ({ response: ports.proxy.request(request.method, request.path, request.body, { signal }) });
  return draftSourcesOf(draft).length > 0
    ? ports.draftCorrections.withSession(draft.sessionId, async () => (await draftWasCorrected(ports, draft)) ? null : dispatch(), signal)
    : dispatch();
}

// A private preview was never stored by the Proxy, which offers the Hub only what it stored: publishing it stores it first.
async function storedForPublication(ports, draft, signal) {
  const body = { ...draft.request, persist: true, publish: false };
  const started = await dispatched(ports, draft, { method: 'POST', path: '/conversation/distill', body }, signal);
  if (!started) return { refused: invalidatedDraft(draft) };
  const answered = await started.response;
  const stored = answered.ok && answered.data?.status === 'stored' ? draftOf(answered.data, draft, draft.createdAt) : null;
  if (!stored) {
    return { refused: failure(`"${draft.title}" could not be stored for publication: ${answered.ok ? skipReasonOf(answered.data) : answered.error}. The draft was kept.`) };
  }
  const { request: _sent, ...kept } = { ...draft, assets: stored.assets };
  await ports.drafts.update((list) => withStoredDraft(list, draft, kept));
  return { draft: kept };
}

async function publish(ports, listed, signal) {
  const published = await publishedDraft(ports, listed, signal);
  return published.ok ? success(published.text) : failure(published.text);
}

/**
 * Offers one draft to the EvoMap Hub, the same way whoever asks: refused when a correction invalidated it or
 * distillation never confirmed it; a private preview is stored by the Proxy first; then `/asset/submit` with its
 * receipt, or `/asset/submit-candidate` without one, for the Hub to review. `{ ok, text }`; a submitted draft leaves
 * the list, any other keeps it.
 */
export async function publishedDraft(ports, listed, signal) {
  const as = (result) => ({ ok: result.ok, text: result.text });
  const blocked = await publicationBlock(ports, listed);
  if (blocked) return as(blocked);
  const { draft, refused } = listed.request ? await storedForPublication(ports, listed, signal) : { draft: listed };
  if (refused) return as(refused);
  const started = await dispatched(ports, draft, submitRequestOf(draft), signal);
  if (!started) return as(invalidatedDraft(draft));
  const answered = await started.response;
  if (!answered.ok) return { ok: false, text: `"${draft.title}" was not submitted: ${answered.error}. The draft was kept.` };
  await ports.drafts.update((list) => withoutSubmittedDraft(list, draft));
  return { ok: true, text: `Submitted "${draft.title}" to the EvoMap Hub for review (message ${answered.data?.message_id ?? 'pending'}).` };
}

export default {
  name: 'evolver-drafts',
  description: 'List distilled drafts; publish one to the EvoMap Hub for review, or discard it.',
  hint: '[publish|discard <number>]',
  async run(ports, { args, signal }) {
    const [action = '', selector = ''] = args.trim().split(/\s+/);
    const list = await ports.drafts.read();
    if (!action) return success(draftsListText(list), { drafts: list.map(({ id, title, summary }) => ({ id, title, summary })) });
    if (action !== 'publish' && action !== 'discard') return failure(USAGE);
    const draft = draftNamed(list, selector);
    if (!draft) return failure(`No draft matches "${selector}".\n\n${draftsListText(list)}`);
    return action === 'publish' ? publish(ports, draft, signal) : discard(ports, draft);
  },
};
