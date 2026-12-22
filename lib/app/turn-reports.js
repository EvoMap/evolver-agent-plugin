// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { AGENT_REPORTED, OBSERVED, agentReportedReportOf, checkSourceOf, immediateReportOf } from '../reuse.js';
import { reportedSelfAssessmentOf, selfAssessmentOf, selfAssessmentPhraseOf } from '../self-assessment.js';

export { AGENT_REPORTED, OBSERVED };

export const taskSessionId = (identity, sessionId) => `${identity.agent}:${sessionId}`;

export function closingAssessmentOf(answer) {
  const closing = String(answer ?? '').trimEnd().split('\n').at(-1);
  return /^\s*>/.test(closing) ? null : selfAssessmentOf(closing);
}

/**
 * The turn-end reports of `assets`, each with the turn's checks. Only checks the host observed count as evidence; a
 * check the agent reported, or one of any other source, counts as exposure. The agent's own verdict on the strategy,
 * the `Evolver reuse:` line closing its `answer`, rides along as `evidence.self_assessment` (enums only) on the
 * reports of the strategies booked into `turn`, the turn that answer closes: a strategy of an earlier turn reported
 * late was not what the answer judged. An explicit opt-out can exclude a check, never validate one.
 */
export function turnReportsOf(identity, assets, { reason, checks, source = OBSERVED, answer = '', assessment = closingAssessmentOf(answer), turn = null }) {
  const reportOf = checkSourceOf(source) === OBSERVED ? immediateReportOf : agentReportedReportOf;
  return assets.map((asset) => {
    const judged = assessment && turn !== null && asset.turn === turn;
    const applied = asset.unused || (judged && assessment.verdict === 'unused') ? 'unused' : 'used';
    const report = reportOf({ asset, platform: identity.agent, sessionId: taskSessionId(identity, asset.sessionId), turn: asset.turn, turnReason: reason, checks, applied });
    return { report: judged ? withSelfAssessment(report, assessment) : report, sessionId: asset.sessionId };
  });
}

function withSelfAssessment(report, assessment) {
  return {
    ...report,
    reason: `${report.reason}${selfAssessmentPhraseOf(assessment)}`,
    evidence: { ...report.evidence, self_assessment: reportedSelfAssessmentOf(assessment) },
  };
}
