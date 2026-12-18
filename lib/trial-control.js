// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { verdictOf } from './checks.js';
import { turnTaskId } from './reuse.js';

// The Proxy holds a trial Gene back from a share of the turns it would fit, so its effect can be measured against
// turns that went without it. A withheld turn reports how its last check ended, as the turns that got it do; one that
// ran no check is settled later by the same follow-ups an injected turn gets: the next prompt's label, or whether the
// next session kept its edits.

export const TRIAL_CONTROL_PATH = '/asset/trial-control';

const PASSED_BY_FOLLOW_UP = Object.freeze({ praise: true, correction: false, kept: true, reverted: false });

/**
 * The outbox entries of a turn's withheld trial Genes (`{ asset_id, withheld_id }`), one per asset, each under the
 * withholding it answers, `passed` left out when the turn ran no check with a known result: none when a later recall
 * of the turn injected the Gene after all, since then it is no control.
 */
export function trialControlEntriesOf({ platform, taskSessionId, sessionId, turn, withheld, injectedIds, checks }) {
  const verdict = verdictOf(checks?.at(-1));
  const named = withheld.filter((entry) => typeof entry?.withheld_id === 'string' && entry.withheld_id);
  const firstPerAsset = named.filter((entry, index) => named.findIndex((other) => other.asset_id === entry.asset_id) === index);
  return firstPerAsset.filter((entry) => !injectedIds.has(entry.asset_id)).map(({ asset_id: assetId, withheld_id: withheldId }) => ({
    report: {
      asset_id: assetId, withheld_id: withheldId, task_id: turnTaskId(taskSessionId, turn),
      ...(verdict === 'unknown' ? {} : { passed: verdict === 'passed' }), platform,
    },
    sessionId,
    path: TRIAL_CONTROL_PATH,
  }));
}

/** A control its turn left unsettled, as it waits among the turn's reuses for a follow-up; null for a settled one. */
export function unsettledControlOf({ report }) {
  if (typeof report.passed === 'boolean') return null;
  return { assetId: report.asset_id, withheldId: report.withheld_id, taskId: report.task_id, platform: report.platform };
}

/** The follow-up that settles an unsettled control at `stage` ('correction' or 'retention'), or null when `label` says nothing. */
export function controlFollowUpOf({ assetId, withheldId, taskId, platform }, stage, label, sessionId) {
  const passed = PASSED_BY_FOLLOW_UP[label];
  if (passed === undefined) return null;
  return {
    report: { asset_id: assetId, withheld_id: withheldId, task_id: `${taskId}:${stage}`, passed, ...(platform ? { platform } : {}) },
    sessionId,
    path: TRIAL_CONTROL_PATH,
  };
}
