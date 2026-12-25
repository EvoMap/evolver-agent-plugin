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

test('a turn report carries the agent\'s assessment beside the evidence, never instead of it, and no free text', () => {
  const answer = 'Done.\nEvolver reuse: negative | path: longer | tokens: cost | quality: same — the steps did not apply to alice@example.com';
  const [{ report }] = turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks: PASSED, answer, turn: ASSET.turn });
  assert.equal(report.outcome, 'success');
  assert.equal(report.evidence.tier, 'L1');
  assert.deepEqual(report.evidence.self_assessment, { verdict: 'negative', path: 'longer', tokens: 'cost', quality: 'same', reported_by: 'agent' });
  assert.match(report.reason, /The agent judged the strategy negative \(path longer, tokens cost, quality same\)\.$/);
  assert.equal(JSON.stringify(report).includes('alice@example.com'), false, 'the model\'s free text never leaves the machine');
  assert.equal(selfAssessmentPhraseOf(null), '');
});

test('a strategy of an earlier turn reported late is not judged by this turn\'s answer', () => {
  const answer = 'Evolver reuse: positive | path: shorter';
  const earlier = { ...ASSET, assetId: 'sha256:' + 'b'.repeat(64), turn: 1 };
  const reports = turnReportsOf(IDENTITY, [earlier, ASSET], { reason: 'answer', checks: PASSED, answer, turn: ASSET.turn });
  assert.deepEqual(reports.map(({ report }) => Boolean(report.evidence.self_assessment)), [false, true]);
  assert.equal(turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks: PASSED, answer })[0].report.evidence.self_assessment, undefined, 'no turn named, nothing judged');
});

test('a word on the object prototype is no verdict and no level', () => {
  for (const word of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(selfAssessmentOf(`Evolver reuse: ${word} | path: shorter`), null, word);
  }
  assert.equal(selfAssessmentOf('Evolver reuse: positive | path: constructor').path, 'unknown');
});

test('markdown emphasis on the marker, the verdict or the whole line is read through', () => {
  for (const line of ['**Evolver reuse: negative** | path: longer', '__Evolver reuse: negative__ | path: longer', '_Evolver reuse:_ `negative` | path: longer', '- **Evolver reuse:** **negative** | path: longer']) {
    assert.deepEqual([selfAssessmentOf(line)?.verdict, selfAssessmentOf(line)?.path], ['negative', 'longer'], line);
  }
});

test('a closing unused verdict reports a mismatch without taking credit or blame for a check', () => {
  const answer = 'Done.\nEvolver reuse: unused | path: same | tokens: same | quality: same — unrelated private detail';
  for (const source of ['observed', 'reported']) {
    for (const checks of [[], PASSED, [{ command: 'npm test', exit: 1, failed: true }]]) {
      const [{ report }] = turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks, answer, source, turn: ASSET.turn });
      assert.equal(report.evidence.applied, 'unused');
      assert.equal(report.outcome, 'mismatched');
      assert.equal(report.evidence.tier, 'none');
      assert.equal(report.evidence.check, undefined);
      assert.equal(report.evidence.source, source);
      assert.equal(report.evidence.self_assessment.verdict, 'unused');
      assert.match(report.reason, /applied: unused/);
      assert.doesNotMatch(JSON.stringify(report), /private detail|last test|no check ran/);
    }
  }
});

test('only a closing verdict excludes this turn’s assets, including all steps of a recipe', () => {
  const assets = [1, 2, 2].map((turn, index) => ({ ...ASSET, assetId: String(index), turn }));
  const applied = (answer) => turnReportsOf(IDENTITY, assets, { turn: 2, reason: 'answer', answer, checks: PASSED })
    .map(({ report }) => report.evidence.applied);
  assert.deepEqual(applied('Done.\n**Evolver reuse:** 未使用\n'), ['used', 'unused', 'unused']);
  for (const example of ['> Evolver reuse: unused', 'Evolver reuse: unused\nThis was an example.', 'Evolver reuse: positive']) {
    assert.deepEqual(applied(example), ['used', 'used', 'used']);
  }
});

test('a turn whose answer holds no assessment reports as before', () => {
  const [{ report }] = turnReportsOf(IDENTITY, [ASSET], { reason: 'answer', checks: PASSED, answer: 'Done.' });
  assert.equal(report.evidence.self_assessment, undefined);
  assert.equal(report.reason, 'Injected by Evolver into turn 2; applied: used; last test passed.');
});
