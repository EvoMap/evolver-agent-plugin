// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { feedbackLabelOf } from '../feedback-label.js';
import { promptTextOf } from '../recall.js';
import { retentionOf } from '../retention.js';
import { correctionReportOf, retentionReportOf } from '../reuse.js';
import { controlFollowUpOf } from '../trial-control.js';

/** How the person's next prompt reads the last turn: 'correction', 'praise' or null. */
export const followUpLabelOf = (prompt) => feedbackLabelOf(promptTextOf(prompt));

// A control waiting among the reuses carries the id of its withholding and is settled under it, not reported as reuse.
function followUpsOf(waiting, stage, label, sessionId, reportOfReuse) {
  return waiting.map((item) => {
    if (item.withheldId) return controlFollowUpOf(item, stage, label, sessionId);
    const report = reportOfReuse(item, label);
    return report && { report, sessionId };
  }).filter((entry) => entry !== null);
}

export function correctionReportsOf(labelable, label, sessionId) {
  return followUpsOf(labelable, 'correction', label, sessionId, correctionReportOf);
}

/** Retention reports for an earlier turn's edits, given each file's hash before, after and now. */
export function retentionReportsOf({ sessionId, reuses, files }) {
  return followUpsOf(reuses, 'retention', retentionOf(files).class, sessionId, retentionReportOf);
}
