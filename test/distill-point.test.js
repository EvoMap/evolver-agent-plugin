import assert from 'node:assert/strict';
import { test } from 'node:test';

import { pointProblemOf, pointsAnswerOf } from '../lib/distill/point.js';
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

test('the screen samples a trigger-only answer three times, covered or not; an unread judgment voids it', async () => {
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

  const known = answering(['{"covered": true}', '{"covered": true}', '{"covered": true}']);
  assert.deepEqual((await screenOf(POINT, known.ask)).samples.map(({ covered }) => covered), [true, true, true]);
  assert.equal(known.asked.length, 6);

  assert.equal(await screenOf(POINT, answering(['maybe']).ask), null);
});

const LONG_TRIGGER = `Tests fail with MaxRetriesPerRequestError ${'while the Redis connection drops '.repeat(5)}`.trim();

test('an answer is repaired to the Proxy\'s limits where it can be, and what no repair fixes is named for the rewrite', () => {
  const pointIn = (fields) => JSON.stringify({ insights: [{ ...POINT, ...fields }] });
  const rows = [
    ['a sound point is left as it is', pointIn({}), { point: POINT }],
    ['a long trigger is cut at a word', pointIn({ trigger: LONG_TRIGGER }), { trigger: (text) => text.length <= 160 && text.endsWith('…') && LONG_TRIGGER.startsWith(`${text.slice(0, -1)} `) }],
    ['an insight of four sentences keeps three', pointIn({ insight: 'One here. Two here. Three here. Four here.' }), { insight: 'One here. Two here. Three here.' }],
    ['a Chinese condition keeps its first sentence', pointIn({ applies_when: '测试共用一个 Redis 客户端。连接在负载下断开。' }), { applies_when: '测试共用一个 Redis 客户端。' }],
    ['a lone step becomes a list of one, and a fourth step goes', pointIn({ action: ['Run `a`.', 'Run `b`.', 'Run `c`.', 'Run `d`.'] }), { action: ['Run `a`.', 'Run `b`.', 'Run `c`.'] }],
    ['a lone quote becomes a list', pointIn({ evidence: POINT.evidence[0] }), { evidence: POINT.evidence }],
    ['a quote too long is dropped whole', pointIn({ evidence: ['y'.repeat(401), ...POINT.evidence] }), { evidence: POINT.evidence }],
    ['a portable point binds nothing and gets the default not_when', pointIn({ bound_identifiers: undefined, not_when: '' }), { bound_identifiers: [], not_when: (text) => typeof text === 'string' && text.length > 0 }],
    ['text that is no JSON', 'Nothing worth sharing here.', { problem: 'it holds no JSON object' }],
    ['JSON with no insights list', '{"points": []}', { problem: 'its JSON object has no "insights" list' }],
    ['a point with no evidence or trigger', pointIn({ evidence: [], trigger: ' ' }), { problem: 'insights[0] has no "trigger", "evidence"' }],
    ['a project-bound point naming no identifiers', pointIn({ scope: 'project_bound', bound_identifiers: undefined }), { problem: 'insights[0] has no "bound_identifiers"' }],
  ];
  for (const [name, reply, expected] of rows) {
    const { points, problem } = pointsAnswerOf(reply);
    if (expected.problem) { assert.equal(problem, expected.problem, name); continue; }
    assert.equal(problem, undefined, name);
    const [point] = points;
    if (expected.point) { assert.deepEqual(point, expected.point, name); continue; }
    for (const [field, wanted] of Object.entries(expected)) {
      if (typeof wanted === 'function') assert.ok(wanted(point[field]), `${name}: ${JSON.stringify(point[field])}`);
      else assert.deepEqual(point[field], wanted, name);
    }
  }
});
