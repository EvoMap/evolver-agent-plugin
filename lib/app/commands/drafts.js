// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { draftNamed, draftSourcesOf, draftsListText, submitRequestOf, withoutDraft, withoutSubmittedDraft } from '../../distill.js';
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

async function publish(ports, draft, signal) {
  const blocked = await publicationBlock(ports, draft);
  if (blocked) return blocked;
  const request = submitRequestOf(draft);
  // Hold the correction lock through dispatch only. Wrap the request promise so the lock never waits for HTTP.
  const dispatch = () => ({ response: ports.proxy.request(request.method, request.path, request.body, { signal }) });
  const started = draftSourcesOf(draft).length > 0
    ? await ports.draftCorrections.withSession(draft.sessionId, async () => (await draftWasCorrected(ports, draft)) ? null : dispatch(), signal)
    : dispatch();
  if (!started) return invalidatedDraft(draft);
  const answered = await started.response;
  if (!answered.ok) return failure(`"${draft.title}" was not submitted: ${answered.error}. The draft was kept.`);
  await ports.drafts.update((list) => withoutSubmittedDraft(list, draft));
  return success(`Submitted "${draft.title}" to the EvoMap Hub for review (message ${answered.data?.message_id ?? 'pending'}).`);
}

export default {
  name: 'evolver-drafts',
  description: 'List distilled drafts; publish one to the EvoMap Hub for review, or discard it.',
  hint: '[publish|discard <number>]',
  async run(ports, { args, signal }) {
    const [action = '', selector = ''] = args.trim().split(/\s+/);
    const list = await ports.drafts.read();
    if (!action) return success(draftsListText(list));
    if (action !== 'publish' && action !== 'discard') return failure(USAGE);
    const draft = draftNamed(list, selector);
    if (!draft) return failure(`No draft matches "${selector}".\n\n${draftsListText(list)}`);
    return action === 'publish' ? publish(ports, draft, signal) : discard(ports, draft);
  },
};
