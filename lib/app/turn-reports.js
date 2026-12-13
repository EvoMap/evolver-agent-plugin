// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { AGENT_REPORTED, OBSERVED, agentReportedReportOf, checkSourceOf, immediateReportOf } from '../reuse.js';
import { selfAssessmentOf, selfAssessmentPhraseOf } from '../self-assessment.js';

export { AGENT_REPORTED, OBSERVED };

// The model follows a strategy injected into its turn, so an injection is a use; whether it helped is what the
// outcome, the check, the next prompt and the edits' retention tell.
const APPLIED = 'used';

export const taskSessionId = (identity, sessionId) => `${identity.agent}:${sessionId}`;

/**
 * The turn-end reports of `assets`, each with the turn's checks. Only checks the host observed count as evidence; a
 * check the agent reported, or one of any other source, counts as exposure. The agent's own verdict on the strategy,
 * the `Evolver reuse:` line closing its `answer`, rides along as `evidence.self_assessment` and a sentence of the
 * reason: a claim beside the evidence, which never changes the outcome or the tier.
 */
export function turnReportsOf(identity, assets, { reason, checks, source = OBSERVED, answer = '' }) {
  const reportOf = checkSourceOf(source) === OBSERVED ? immediateReportOf : agentReportedReportOf;
  const assessment = selfAssessmentOf(answer);
  return assets.map((asset) => {
    const report = reportOf({ asset, platform: identity.agent, sessionId: taskSessionId(identity, asset.sessionId), turn: asset.turn, turnReason: reason, checks, applied: APPLIED });
    return { report: assessment ? withSelfAssessment(report, assessment) : report, sessionId: asset.sessionId };
  });
}

function withSelfAssessment(report, assessment) {
  return {
    ...report,
    reason: `${report.reason}${selfAssessmentPhraseOf(assessment)}`,
    evidence: { ...report.evidence, self_assessment: { ...assessment, reported_by: 'agent' } },
  };
}
