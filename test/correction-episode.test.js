import assert from 'node:assert/strict';
import { test } from 'node:test';

import { correctionEpisodesOf, gateOf, isEpisodeReady } from '../lib/distill/gate.js';
import { withAcceptance, withCorrection, withWorkTurn } from '../lib/distill/range.js';
import { looksLikeCorrection } from '../lib/dissatisfaction.js';

const command = (text) => ({ kind: 'command', command: text });
const passed = { kind: 'check', command: 'npm test', exit: 0, failed: false };
const turn = (number, extra = {}) => ({ turn: number, prompt: `p${number}`, steps: [command('kubectl get pods'), command('kubectl logs x'), command('kubectl top pods')], answer: 'a', ...extra });

test('a corrected turn that a later accepted turn redid is a correction episode, with no check at all', () => {
  const turns = [turn(1, { correction: '我要看的是 tokenhub 的调用情况' }), turn(2, { accepted: true })];
  assert.deepEqual(correctionEpisodesOf(turns), { closed: [{ corrected: 1, fixedBy: 2, by: 'accepted' }], open: [] });
  assert.deepEqual(gateOf(turns), { workTurns: 2, episodes: 0, corrections: 1, passed: true, tier: 'experiential', reason: null });
  assert.equal(isEpisodeReady(turns), true);
});

test('a later turn that ends on a passing check closes a correction too, and reaches the verified tier', () => {
  const turns = [turn(1, { correction: 'still failing' }), turn(2, { steps: [passed] })];
  assert.deepEqual(correctionEpisodesOf(turns).closed, [{ corrected: 1, fixedBy: 2, by: 'check' }]);
  assert.equal(gateOf(turns).tier, 'verified');
});

test('a correction nothing closed, or a range that ends corrected, is not enough on its own', () => {
  assert.deepEqual(gateOf([turn(1, { correction: 'wrong' })]), { workTurns: 1, episodes: 0, corrections: 0, passed: false, reason: 'too_little_work' });
  const reCorrected = [turn(1, { correction: 'wrong' }), turn(2, { correction: 'still wrong' })];
  assert.equal(gateOf(reCorrected).passed, false);
  assert.equal(isEpisodeReady(reCorrected), false);
});

test('a fix that was itself corrected does not close the earlier correction', () => {
  const turns = [turn(1, { correction: 'wrong' }), turn(2, { correction: 'also wrong', accepted: true }), turn(3)];
  assert.deepEqual(correctionEpisodesOf(turns), { closed: [], open: [{ corrected: 1, fixedBy: null, by: null }, { corrected: 2, fixedBy: null, by: null }] });
});

test('the last check still decides: a correction episode never lifts a range whose last check failed', () => {
  const failed = { kind: 'check', command: 'npm test', exit: 1, failed: true };
  const turns = [turn(1, { correction: 'wrong' }), turn(2, { accepted: true, steps: [failed] })];
  assert.equal(gateOf(turns).passed, false);
  assert.equal(gateOf(turns).reason, 'last_check_failed');
});

test('acceptance marks the turn in the range and survives the turn being judged again', () => {
  const context = { now: 1, sessionEpoch: 5 };
  let pending = withWorkTurn({}, 's1', turn(1), context);
  pending = withWorkTurn(pending, 's1', turn(2), { ...context, now: 2 });
  pending = withCorrection(pending, 's1', 1, 'wrong', 3, { sessionEpoch: 5 });
  pending = withAcceptance(pending, 's1', 2, 4, { sessionEpoch: 5 });
  assert.equal(pending.s1.turns[1].accepted, true);
  pending = withWorkTurn(pending, 's1', turn(2), { ...context, now: 5 });
  assert.equal(pending.s1.turns[1].accepted, true);
  assert.equal(gateOf(pending.s1.turns).corrections, 1);
  assert.equal(withAcceptance(pending, 's1', 9, 6), undefined);
  assert.equal(withAcceptance(pending, 's1', 2, 6, { sessionEpoch: 7 }), undefined);
});

test('a redirection to what the person wanted instead reads as a correction', () => {
  for (const text of ['我要看的是tokenhub的调用情况', '我想查的是 429 的用户', '看错了，是 prod 集群', "that's not what I asked for", 'I meant the staging cluster, not prod']) {
    assert.equal(looksLikeCorrection(text), true, text);
  }
  for (const text of ['我要看看日志', '帮我查一下 429', 'show me the logs']) assert.equal(looksLikeCorrection(text), false, text);
});

test('a turn holds one verdict of the person\'s at a time: acceptance and correction take each other back', () => {
  const context = { now: 1, sessionEpoch: 5 };
  let pending = withWorkTurn({}, 's1', turn(1), context);
  pending = withWorkTurn(pending, 's1', turn(2), { ...context, now: 2 });
  pending = withCorrection(pending, 's1', 1, 'wrong', 3, { sessionEpoch: 5 });
  pending = withAcceptance(pending, 's1', 2, 4, { sessionEpoch: 5 });
  assert.equal(correctionEpisodesOf(pending.s1.turns).closed.length, 1);
  pending = withCorrection(pending, 's1', 2, 'still wrong', 5, { sessionEpoch: 5 });
  assert.deepEqual([pending.s1.turns[1].accepted, pending.s1.turns[1].correction], [undefined, 'still wrong']);
  assert.equal(correctionEpisodesOf(pending.s1.turns).closed.length, 0, 'a stale acceptance closes nothing');
  pending = withWorkTurn(pending, 's1', turn(2), { ...context, now: 6 });
  assert.equal(pending.s1.turns[1].accepted, undefined, 'judging the turn again brings no acceptance back');
});

test('asking whether something is the case is no redirection', () => {
  for (const text of ['我要看是不是 tokenhub 的问题', '我想查是不是限流导致的', '我要看的是不是这个看板？']) assert.equal(looksLikeCorrection(text), false, text);
});
