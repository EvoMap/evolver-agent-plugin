import assert from 'node:assert/strict';
import { test } from 'node:test';

import { distillDue, distillSession } from '../../lib/app/distill-session.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { RATE_LIMIT_WAIT_MAX_MS } from '../../lib/app/distill-model.js';
import { RETRY_BASE_MS } from '../../lib/distill/range.js';
import { checkAtomicPoint } from '../fixtures/core-atomic-point.mjs';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, firstPromptLineOf, fixTurn, pointAnswerTo, pointFor, screeningAnswer } from './work-turns.js';

const PROJECT = { root: '/proj', head: 'f'.repeat(40), diff: '' };
const SESSION_MODEL = 'model-x';
const distills = (requests) => requests.filter(({ path }) => path === '/conversation/distill');

/**
 * A fake model port: `answers[model]` answers each prompt sent to that model, as a text, a value written as JSON, or
 * `(prompt, call) => either`, and throws what it throws. Every call is kept as `[model, prompt]`.
 */
function fakeModels(answers) {
  const calls = [];
  const port = {
    complete: async (model, prompt) => {
      calls.push([model, prompt]);
      const answer = answers[model];
      if (!answer) throw new Error(`no fake answers ${model}`);
      const value = typeof answer === 'function' ? answer(prompt, calls.filter(([asked]) => asked === model).length) : answer;
      return { answer: typeof value === 'string' ? value : JSON.stringify(value), usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  return { port, calls, modelsCalled: () => calls.map(([model]) => model) };
}

async function endedSession(model, { distillModels = null } = {}) {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model });
  made.ports.distillModels = () => distillModels;
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  return made;
}

const portableFor = (prompt) => [{ ...pointFor(prompt), scope: 'portable', bound_identifiers: [], trigger: 'Tests fail with MaxRetriesPerRequestError while Redis reconnects' }];

test('without distill models in Evolver\'s settings, the session\'s own route writes and screens the points', async () => {
  const models = fakeModels({ [SESSION_MODEL]: screeningAnswer(portableFor) });
  const made = await endedSession(models.port);
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.deepEqual([...new Set(models.modelsCalled())], [SESSION_MODEL]);
});

test('the configured distill model writes the points and screens them, and the session\'s route is not asked', async () => {
  const models = fakeModels({ 'distill-a': screeningAnswer(portableFor), [SESSION_MODEL]: () => assert.fail('the session route is only a fallback') });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a', 'distill-b'] } });
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.equal(models.calls.length, 1 + 2 * 3, 'one extraction and three trigger-only samples, each judged');
  assert.deepEqual([...new Set(models.modelsCalled())], ['distill-a']);
});

test('a 429 that names its wait is waited out on the same model, costing the range no try', async () => {
  const limitedOnce = (prompt, call) => {
    if (call === 1) throw new Error('API Error: 429 {"type":"rate_limit_error","message":"Too many requests"} retry-after: 7');
    return screeningAnswer(portableFor)(prompt);
  };
  const models = fakeModels({ 'distill-a': limitedOnce, 'distill-b': () => assert.fail('a rate limit with a short wait keeps its model') });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a', 'distill-b'] } });
  const before = made.ports.clock.now();
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.ok(made.ports.clock.now() - before >= 7_000, 'it slept the 7 s the provider named');
  assert.deepEqual(models.modelsCalled().slice(0, 2), ['distill-a', 'distill-a']);
  assert.equal((await made.ports.candidates.read()).s1, undefined, 'the range is done with');
});

test('a 429 with no usable wait leaves the range for later without counting a try', async () => {
  const rows = [
    ['no wait named', 'litellm.RateLimitError: No deployments available for selected model', RETRY_BASE_MS],
    ['a wait too long to take here', `429 Too Many Requests; retry after ${RATE_LIMIT_WAIT_MAX_MS / 1000 + 60} seconds`, RATE_LIMIT_WAIT_MAX_MS + 60_000],
  ];
  for (const [name, message, wait] of rows) {
    const models = fakeModels({ [SESSION_MODEL]: () => { throw new Error(message); } });
    const made = await endedSession(models.port);
    const now = made.ports.clock.now();
    const [outcome] = await distillDue(made.ports);
    assert.equal(outcome.status, 'rate_limited', name);
    const range = (await made.ports.candidates.read()).s1;
    assert.deepEqual([range.attempts, range.claimedBy, range.retryAt], [0, null, now + wait], name);
    assert.deepEqual(distills(made.requests), [], name);
  }
});

test('a model the account may not use is passed over for the next, which writes and screens the points', async () => {
  const models = fakeModels({
    'distill-a': () => { throw new Error('Error: 401 {"error":{"message":"Authentication Error, Invalid proxy server token passed"}}'); },
    'distill-b': () => { throw new Error('403 Forbidden: team not allowed to access model. This team can only access models=[\'small\']'); },
    [SESSION_MODEL]: screeningAnswer(portableFor),
  });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a', 'distill-b'] } });
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.deepEqual(models.modelsCalled().slice(0, 3), ['distill-a', 'distill-b', SESSION_MODEL]);
  assert.deepEqual([...new Set(models.modelsCalled().slice(3))], [SESSION_MODEL], 'the screen stays on the model that answered');
});

test('when no model may be used the range waits without a try, and distilling now hands the points to the agent', async () => {
  const denied = () => { throw new Error('401 Unauthorized'); };
  const models = fakeModels({ 'distill-a': denied, [SESSION_MODEL]: denied });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a'] } });
  const [outcome] = await distillDue(made.ports);
  assert.deepEqual([outcome.status, outcome.reason], ['unavailable', 'auth_failed']);
  const range = (await made.ports.candidates.read()).s1;
  assert.deepEqual([range.attempts, range.blocked?.reason], [0, 'auth_failed']);
  assert.deepEqual(await distillDue(made.ports), [], 'a parked range is not tried again in the background');

  const asked = await distillSession(made.ports, { sessionId: 's1' });
  assert.equal(asked.status, 'unavailable');
  assert.match(asked.agentGene.prompt, /WORK RECORD \(numbered lines\):/);
  assert.deepEqual(distills(made.requests), []);
});

test('an answer no repair can use is asked for once more with its problem, and the rewrite is sent', async () => {
  const rows = [
    ['broken JSON', () => '{"insights": [{"scope": "project_bound", "surface": "ioredis",', /because it holds no JSON object/],
    ['no insights list', () => JSON.stringify({ points: [] }), /because its JSON object has no "insights" list/],
    ['a required field unsaid', (prompt) => JSON.stringify({ insights: [{ ...pointFor(prompt), evidence: undefined }] }), /because insights\[0\] has no "evidence"/],
  ];
  for (const [name, firstAnswer, problem] of rows) {
    const models = fakeModels({ [SESSION_MODEL]: (prompt, call) => (call === 1 ? firstAnswer(prompt) : pointAnswerTo(prompt)) });
    const made = await endedSession(models.port);
    const [outcome] = await distillDue(made.ports);
    assert.equal(outcome.status, 'drafted', name);
    assert.equal(models.calls.length, 2, name);
    assert.match(models.calls[1][1], /YOUR PREVIOUS ANSWER \(could not be used\):/, name);
    assert.match(models.calls[1][1], problem, name);
    assert.deepEqual(distills(made.requests)[0].body.distill_usage, { inputTokens: 20, outputTokens: 10 }, `${name}: both calls are counted`);
  }
});

test('an answer still unusable after its rewrite fails the distillation as unparsed', async () => {
  const models = fakeModels({ [SESSION_MODEL]: 'I could not find anything to share.' });
  const made = await endedSession(models.port);
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'unparsed');
  assert.equal(models.calls.length, 2);
  assert.equal((await made.ports.outcomes.read()).at(-1).error, 'it holds no JSON object');
});

test('fields past the Proxy\'s limits are cut to them and the point passes its intake; an overlong quote is dropped, never cut', async () => {
  const longQuote = 'x'.repeat(401);
  const overlong = (prompt) => ({
    ...pointFor(prompt),
    scope: 'portable',
    surface: 'ioredis client library used in the integration test suite under heavy connection churn and load',
    trigger: 'Tests fail with MaxRetriesPerRequestError: Reached the max retries per request limit (which is 20) while the Redis connection drops and reconnects under heavy parallel load',
    insight: 'The client gives up after a fixed number of retries per request. A dropped connection then fails the test. The reconnect never gets the chance to finish. Raising the limit hides the problem.',
    action: ['Set `maxRetriesPerRequest: null` in the client options.', 'Run `npm test` again.', 'Close the client in teardown.', 'Repeat with `--runInBand`.'],
    applies_when: 'A test suite shares one Redis client. The connection drops under load.',
    evidence: [longQuote, firstPromptLineOf(prompt)],
    bound_identifiers: undefined,
    not_when: undefined,
  });
  const models = fakeModels({ [SESSION_MODEL]: screeningAnswer((prompt) => [overlong(prompt)]) });
  const made = await endedSession(models.port);
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.equal(models.calls.filter(([, prompt]) => prompt.includes('YOUR PREVIOUS ANSWER')).length, 0, 'a repairable answer is not asked for again');
  const [{ body }] = distills(made.requests);
  const checked = checkAtomicPoint(body.point, body.screen, body.record);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  assert.equal(body.point.trigger.length <= 160, true);
  assert.equal(body.point.action.length, 3);
  assert.deepEqual(body.point.evidence, ['fix the flaky redis retries'], 'the overlong quote went whole');
  assert.equal(body.point.insight, 'The client gives up after a fixed number of retries per request. A dropped connection then fails the test. The reconnect never gets the chance to finish.');
  assert.equal(body.point.applies_when, 'A test suite shares one Redis client.');
  assert.deepEqual([body.point.bound_identifiers, typeof body.point.not_when], [[], 'string']);
});

test('a wrong distill.models entry is reported without calling a model, and a capturing runtime refuses any', async () => {
  const rows = [
    ['a broken entry', { error: 'distill.models.testagent must list 1 to 8 models, each a name or an object of names' }, {}],
    ['a model in another shape', { models: [{ model: 'distill-a' }] }, {}],
    ['a runtime bound to its route', { models: ['distill-a'] }, { capture: () => SESSION_MODEL }],
  ];
  for (const [name, distillModels, extra] of rows) {
    const models = fakeModels({});
    const made = await endedSession({ ...models.port, ...extra }, { distillModels });
    const [outcome] = await distillDue(made.ports);
    assert.deepEqual([outcome.status, outcome.reason], ['blocked', 'settings_invalid'], name);
    assert.equal(models.calls.length, 0, name);
    assert.match(outcome.error, /distill\.models/, name);
  }
});
