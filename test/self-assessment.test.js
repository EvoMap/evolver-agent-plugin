import assert from 'node:assert/strict';
import { test } from 'node:test';

import { turnReportsOf } from '../lib/app/turn-reports.js';
import { SELF_ASSESSMENT_INSTRUCTION, selfAssessmentOf, selfAssessmentPhraseOf } from '../lib/self-assessment.js';

const IDENTITY = { agent: 'antigravity' };
const ASSET = { assetId: 'sha256:' + 'a'.repeat(64), sessionId: 's1', turn: 2 };
const PASSED = [{ command: 'npm test', exit: 0, failed: false }];

test('the instruction names the line the parser reads, every field and every verdict', () => {
  for (const word of ['Evolver reuse:', 'positive', 'neutral', 'negative', 'unused', 'path:', 'tokens:', 'quality:']) {
    assert.ok(SELF_ASSESSMENT_INSTRUCTION.includes(word), word);
  }
});

test('a structured line gives the verdict, each dimension and the reason', () => {
  const answer = 'Fixed it.\n\nEvolver reuse: positive | path: shorter | tokens: saved | quality: same — skipped probing the gateway';
  assert.deepEqual(selfAssessmentOf(answer), { verdict: 'positive', path: 'shorter', tokens: 'saved', quality: 'same', reason: 'skipped probing the gateway' });
});

test('Chinese verdicts and markdown emphasis read the same', () => {
  assert.deepEqual(selfAssessmentOf('**Evolver reuse:** 负向 | path: longer | tokens: cost | quality: same — 策略与本问题无关'),
    { verdict: 'negative', path: 'longer', tokens: 'cost', quality: 'same', reason: '策略与本问题无关' });
});

test('prose after the verdict still gives what its wording says, and unknown for the rest', () => {
  assert.deepEqual(selfAssessmentOf('Evolver reuse: positive — skipped probing the gateway, same quality.'),
    { verdict: 'positive', path: 'shorter', tokens: 'unknown', quality: 'same', reason: 'skipped probing the gateway, same quality.' });
});

test('the last line counts; no line or an unknown verdict is no assessment', () => {
  assert.equal(selfAssessmentOf('Evolver reuse: negative\nmore\nEvolver reuse: positive').verdict, 'positive');
  for (const answer of ['', 'no line here', 'Evolver reuse: maybe | path: shorter', undefined]) assert.equal(selfAssessmentOf(answer), null, String(answer));
});

test('a secret in the reason is redacted before it is reported', () => {
  const { reason } = selfAssessmentOf('Evolver reuse: neutral — the key sk-evomap-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA was wrong');
  assert.equal(reason.includes('sk-evomap-AAAA'), false);
});

test('a turn report carries the agent\'s assessment beside the evidence, never instead of it', () => {
  const answer = 'Done.\nEvolver reuse: negative | path: longer | tokens: cost | quality: same — the steps did not apply';
  const [{ report }] = turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks: PASSED, answer });
  assert.equal(report.outcome, 'success');
  assert.equal(report.evidence.tier, 'L1');
  assert.deepEqual(report.evidence.self_assessment, { verdict: 'negative', path: 'longer', tokens: 'cost', quality: 'same', reason: 'the steps did not apply', reported_by: 'agent' });
  assert.match(report.reason, /The agent judged the strategy negative \(path longer, tokens cost, quality same\): the steps did not apply\.$/);
  assert.equal(selfAssessmentPhraseOf(null), '');
});

test('a turn whose answer holds no assessment reports as before', () => {
  const [{ report }] = turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks: PASSED, answer: 'Done.' });
  assert.equal(report.evidence.self_assessment, undefined);
  assert.equal(report.reason, 'Injected by Evolver into turn 2; applied: used; last test passed.');
});
