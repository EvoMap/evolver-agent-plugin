import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pointProblemOf } from '../lib/distill/point.js';
import { screenOf } from '../lib/distill/screen.js';

const RECORD = [{ kind: 'prompt', text: 'fix the flaky redis retries' }, { kind: 'output', text: 'MaxRetriesPerRequestError: Reached the max ↵ retries per request limit' }];
const POINT = {
  scope: 'portable', bound_identifiers: [], surface: 'ioredis', trigger: 'Tests fail with MaxRetriesPerRequestError under load',
  insight: 'The client gives up after a fixed retry count per request. A dropped connection then fails the test.',
  action: ['Set `maxRetriesPerRequest: null` and rerun the tests.'],
  applies_when: 'A test suite shares one Redis client.', not_when: 'The credentials are wrong.',
  evidence: ['"MaxRetriesPerRequestError: Reached the max retries per request limit"'],
};

test('a point the Proxy would refuse is named by its reason and field, in the Proxy\'s words', () => {
  const rows = [
    ['a sound point', {}, null],
    ['an unknown scope', { scope: 'global' }, ['ir_invalid', 'point.scope']],
    ['a portable point naming identifiers', { bound_identifiers: ['lib/redis.js'] }, ['ir_invalid', 'point.bound_identifiers']],
    ['a project-bound point naming none', { scope: 'project_bound' }, ['ir_invalid', 'point.bound_identifiers']],
    ['an insight of four sentences', { insight: 'One here. Two here. Three here. Four here.' }, ['ir_invalid', 'point.insight']],
    ['steps naming nothing exact', { action: ['Make the retries work again.'] }, ['ir_invalid', 'point.action']],
    ['a condition of two sentences', { applies_when: 'Tests share a client. They run in parallel.' }, ['ir_invalid', 'point.applies_when']],
    ['no evidence', { evidence: [] }, ['ir_invalid', 'point.evidence']],
    ['a quote no line holds', { evidence: ['the connection pool was exhausted'] }, ['evidence_not_verbatim', 'point.evidence[0]']],
    ['a quote spliced across two lines', { evidence: [POINT.evidence[0], 'flaky redis retries MaxRetriesPerRequestError'] }, ['evidence_not_verbatim', 'point.evidence[1]']],
  ];
  for (const [name, fields, problem] of rows) {
    const found = pointProblemOf({ ...POINT, ...fields }, RECORD);
    assert.deepEqual(found && [found.reason, found.field], problem, name);
  }
});

test('the screen samples a trigger-only answer three times and stops once most cover the point; an unread judgment voids it', async () => {
  const answering = (votes) => {
    const asked = [];
    const ask = async (prompt) => {
      asked.push(prompt);
      if (prompt.startsWith('You are a senior engineer.')) return ` answer ${asked.length} `;
      return votes.shift();
    };
    return { asked, ask };
  };
  const novel = answering(['{"covered": false}', 'Verdict: {"covered": true}', '{"covered": false}']);
  assert.deepEqual(await screenOf(POINT, novel.ask), { samples: [{ answer: 'answer 1', covered: false }, { answer: 'answer 3', covered: true }, { answer: 'answer 5', covered: false }] });
  assert.match(novel.asked[0], /^You are a senior engineer\. Using ioredis, you observe:\n"Tests fail with MaxRetriesPerRequestError under load"\n/);
  assert.ok(novel.asked.every((prompt) => !prompt.includes('fix the flaky redis')), 'no screen prompt shows the record');

  const known = answering(['{"covered": true}', '{"covered": true}']);
  assert.equal((await screenOf(POINT, known.ask)).samples.length, 2);
  assert.equal(known.asked.length, 4);

  assert.equal(await screenOf(POINT, answering(['maybe']).ask), null);
});
