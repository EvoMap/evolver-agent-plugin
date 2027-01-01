import assert from 'node:assert/strict';
import { test } from 'node:test';

import { candidatesOf, choiceOf, choicePromptOf, isAssessedIn, isAssetId, isBodyShownIn, offeredBodyOf, offerRefOf } from '../lib/asset-choice.js';
import { selfAssessmentOf } from '../lib/self-assessment.js';

const idOf = (digit) => `sha256:${digit.repeat(64)}`;
const HITS = [
  { asset_id: idOf('a'), title: 'gene_repair', summary: 'Send a User-Agent when a CDN answers 403', trigger_text: '403 html,cdn edge', candidate: true },
  { asset_id: idOf('b'), title: 'gene_optimize', summary: 'Retry a failed upload\nwith a growing delay', candidate: false },
];

test('candidates keep the Hub\'s order, at most five, without what the session has seen', () => {
  const many = '123456789'.split('').map((digit) => ({ asset_id: idOf(digit), summary: `Summary ${digit}` }));
  assert.deepEqual(candidatesOf(many, new Set([idOf('2')])).map(({ id }) => id), ['1', '3', '4', '5', '6'].map(idOf));
  const [first, second] = candidatesOf(HITS, new Set());
  assert.equal(first.isUnreviewed, true);
  assert.equal(second.summary, 'Retry a failed upload with a growing delay');
});

test('the choice prompt numbers the candidates and keeps secrets out of it', () => {
  const leaky = [{ asset_id: idOf('c'), summary: 'Use {"token":"fixtureCredential123456"} for uploads' }];
  const prompt = choicePromptOf({ text: 'the upload fails', context: { task: 'ship the uploader', recent_turns: [{ role: 'user', text: 'hello there' }] }, candidates: candidatesOf([...HITS, ...leaky], new Set()) });
  assert.match(prompt, /1\. Send a User-Agent .*\(signals: 403 html,cdn edge\) \[not reviewed yet\]\n2\. Retry a failed upload with a growing delay\n/);
  assert.match(prompt, /<session_task>\nship the uploader\n/);
  assert.match(prompt, /user: hello there/);
  assert.doesNotMatch(prompt, /fixtureCredential123456/);
});

test('only a number of the list is a choice; 0 is none and anything else is no decision', () => {
  const candidates = candidatesOf(HITS, new Set());
  assert.deepEqual(choiceOf('```json\n{"choice": 2, "reason": "same upload failure"}\n```', candidates), { candidate: candidates[1], reason: 'same upload failure' });
  assert.deepEqual(choiceOf('{"choice":0,"reason":"unrelated"}', candidates), { candidate: null, reason: 'unrelated' });
  for (const answer of ['{"choice":3}', '{"choice":-1}', '{"choice":"1"}', 'the second one', '', null, '{"choice":1.5}', '{broken}']) assert.equal(choiceOf(answer, candidates), null, String(answer));
});

test('an offered body is recognised in a tool\'s output, and its asset in the answer\'s closing line', () => {
  const body = offeredBodyOf(idOf('a'), '[Evolution Memory] Name (EvoMap network):\n1. Step\n\nClose with a line.');
  assert.match(body, /^\[Evolution Memory\] Name \(EvoMap network\):\n/);
  assert.ok(isBodyShownIn(JSON.stringify({ output: body }), idOf('a')));
  assert.ok(!isBodyShownIn(JSON.stringify({ output: body }), idOf('b')));
  assert.ok(!isBodyShownIn(`cat: /state/offers/${offerRefOf(idOf('a'))}.md: Permission denied`, idOf('a')), 'a failed read shows no body');
  const answer = 'Fixed.\n\nEvolver reuse: positive | path: shorter | tokens: saved | quality: better | asset: aaaaaaaaaaaa — it named the header';
  assert.ok(isAssessedIn(answer, idOf('a')));
  assert.ok(!isAssessedIn(answer, idOf('b')));
  assert.deepEqual(selfAssessmentOf(answer), { verdict: 'positive', path: 'shorter', tokens: 'saved', quality: 'better', reason: 'it named the header' });
});

test('an asset id is a whole sha256 id, nothing around it', () => {
  assert.equal(isAssetId(idOf('a')), true);
  for (const text of ['sha256:abc', `${idOf('a')} and more`, 'fix the upload']) assert.equal(isAssetId(text), false);
});
