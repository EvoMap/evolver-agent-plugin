import assert from 'node:assert/strict';
import { test } from 'node:test';

import { distillDue, distillSession } from '../../lib/app/distill-session.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { RATE_LIMIT_WAIT_MAX_MS } from '../../lib/app/distill-model.js';
import { RETRY_BASE_MS } from '../../lib/distill/range.js';
import { checkKeyMethod } from '../fixtures/core-key-method.mjs';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, fixTurn, methodAnswerTo, methodFor } from './work-turns.js';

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

test('without distill models in Evolver\'s settings, the session\'s own route writes the methods', async () => {
  const models = fakeModels({ [SESSION_MODEL]: methodAnswerTo });
  const made = await endedSession(models.port);
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.deepEqual([...new Set(models.modelsCalled())], [SESSION_MODEL]);
});

test('the configured distill model writes the methods, and the session\'s route is not asked', async () => {
  const models = fakeModels({ 'distill-a': methodAnswerTo, [SESSION_MODEL]: () => assert.fail('the session route is only a fallback') });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a', 'distill-b'] } });
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.equal(models.calls.length, 1, 'one extraction, and no screen');
  assert.deepEqual([...new Set(models.modelsCalled())], ['distill-a']);
});

test('a 429 that names its wait is waited out on the same model, costing the range no try', async () => {
  const limitedOnce = (prompt, call) => {
    if (call === 1) throw new Error('API Error: 429 {"type":"rate_limit_error","message":"Too many requests"} retry-after: 7');
    return methodAnswerTo(prompt);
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

test('a model the account may not use is passed over for the next, which writes the methods', async () => {
  const models = fakeModels({
    'distill-a': () => { throw new Error('Error: 401 {"error":{"message":"Authentication Error, Invalid proxy server token passed"}}'); },
    'distill-b': () => { throw new Error('403 Forbidden: team not allowed to access model. This team can only access models=[\'small\']'); },
    [SESSION_MODEL]: methodAnswerTo,
  });
  const made = await endedSession(models.port, { distillModels: { models: ['distill-a', 'distill-b'] } });
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.deepEqual(models.modelsCalled(), ['distill-a', 'distill-b', SESSION_MODEL]);
});

test('when no model may be used the range waits without a try, and distilling now hands the methods to the agent', async () => {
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
    ['broken JSON', () => '{"methods": [{"gene": {"title": "Stop a Redis client",', /because it holds no JSON object/],
    ['no methods list', () => JSON.stringify({ insights: [] }), /because its JSON object has no "methods" list/],
    ['a required field unsaid', (prompt) => JSON.stringify({ methods: [{ ...methodFor(prompt), gene: { ...methodFor(prompt).gene, summary: undefined } }] }), /because methods\[0\] has no "gene.summary"/],
    ['a strategy recall could never inject', (prompt) => JSON.stringify({ methods: [{ ...methodFor(prompt), gene: { ...methodFor(prompt).gene, strategy: Array(10).fill('s'.repeat(400)) } }] }), /because methods\[0\] has a strategy, avoid and validation over 4000 characters together/],
  ];
  for (const [name, firstAnswer, problem] of rows) {
    const models = fakeModels({ [SESSION_MODEL]: (prompt, call) => (call === 1 ? firstAnswer(prompt) : methodAnswerTo(prompt)) });
    const made = await endedSession(models.port);
    const [outcome] = await distillDue(made.ports);
    assert.equal(outcome.status, 'drafted', name);
    assert.equal(models.calls.length, 2, name);
    assert.match(models.calls[1][1], /YOUR PREVIOUS ANSWER \(could not be used\):/, name);
    assert.match(models.calls[1][1], problem, name);
    assert.deepEqual(distills(made.requests)[0].body.distill_usage, { inputTokens: 20, outputTokens: 10 }, `${name}: both calls are counted`);
  }
});

test('a Gene naming this project is asked for once more with the names, and one still naming it after the rewrite is not sent', async () => {
  const naming = (prompt) => ({ methods: [{ ...methodFor(prompt), gene: { ...methodFor(prompt).gene, title: 'Stop the redis.js client from failing tests' } }] });
  const rows = [
    ['generalized on rewrite', (prompt, call) => (call === 1 ? naming(prompt) : methodAnswerTo(prompt)), 'drafted', 1, undefined],
    ['still naming it', naming, 'rejected', 0, ['redis.js']],
  ];
  for (const [name, answer, status, sent, logged] of rows) {
    const models = fakeModels({ [SESSION_MODEL]: answer });
    const made = await endedSession(models.port);
    const [outcome] = await distillDue(made.ports);
    assert.match(models.calls[0][1], /THIS PROJECT'S TERMS: [^\n]*redis\.js/, `${name}: the model is told the terms before it writes`);
    assert.match(models.calls[1][1], /because methods\[0\] names this project's "redis\.js" in its Gene/, name);
    assert.equal(outcome.status, status, name);
    assert.equal(distills(made.requests).length, sent, name);
    assert.deepEqual((await made.ports.outcomes.read()).at(-1).terms, logged, `${name}: a refusal names the terms`);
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

test('a long method is sent as the model wrote it and passes the Proxy\'s intake, every step and its not-in-record mark kept', async () => {
  const long = (prompt) => {
    const method = methodFor(prompt);
    return {
      gene: {
        ...method.gene,
        title: 'Stop a Redis client from failing the integration tests whenever its connection drops under heavy load',
        signals: [...method.gene.signals, 'A', 'B', 'C', 'D'],
        strategy: [...method.gene.strategy, `(not in record) ${'Open the authenticated client and read its network panel. '.repeat(10)}`, 'E', 'F', 'G'],
        avoid: ['a', 'b', 'c', 'd', 'e'],
      },
      capsule: method.capsule,
    };
  };
  const models = fakeModels({ [SESSION_MODEL]: (prompt) => ({ methods: [long(prompt)] }) });
  const made = await endedSession(models.port);
  const [outcome] = await distillDue(made.ports);
  assert.equal(outcome.status, 'drafted');
  assert.equal(models.calls.filter(([, prompt]) => prompt.includes('YOUR PREVIOUS ANSWER')).length, 0, 'an answer within recall\'s budget is not asked for again');
  const [{ body }] = distills(made.requests);
  const checked = checkKeyMethod(body.method, body.record);
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const { gene } = body.method;
  assert.deepEqual(gene, long(models.calls[0][1]).gene);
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
