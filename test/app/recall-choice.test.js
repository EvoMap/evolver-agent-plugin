import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runBackgroundTasks } from '../../lib/app/background.js';
import search from '../../lib/app/commands/search.js';
import { promptSubmitted, recallForToolResult, takeWaitingStrategy } from '../../lib/app/prompt.js';
import { adoptOpenedOffers } from '../../lib/app/recall-choice.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { ASSET, PROMPT, memoryPorts } from './memory-ports.js';

const PRIVATE = { running: true, hub_source: 'phub_active', hub_mode: 'public' };
const idOf = (digit) => `sha256:${digit.repeat(64)}`;
const summaryOf = (digit, summary, extra = {}) => ({ asset_id: idOf(digit), title: 'gene_repair', summary, ...extra });
const HITS = [summaryOf('1', 'Rotate the signing key'), summaryOf('2', 'Bound the redis retries'), summaryOf('3', 'Translate release notes', { candidate: true })];
const BODIES = [
  { ...HITS[0], strategy: ['Issue the new key', 'Revoke the old key'] },
  { ...HITS[1], strategy: ['Set maxRetriesPerRequest to null', 'Close the client in teardown'] },
  { ...HITS[2], strategy: ['Collect the notes'] },
];
const modelAnswering = (answer) => {
  const asked = [];
  return { asked, complete: async (model, prompt) => { asked.push({ model, prompt }); if (answer instanceof Error) throw answer; return { answer }; } };
};
const setup = (options = {}) => memoryPorts({ assets: HITS, stepAssets: BODIES, status: PRIVATE, ...options });
const ofPath = (requests, path) => requests.filter((request) => request.path === path);
const fetchedIds = (requests) => ofPath(requests, '/asset/fetch').flatMap(({ body }) => body.asset_ids ?? []);
const answered = (extra = {}) => ({ sessionId: 's', reason: 'answer', projectDir: '/proj', ...extra });

test('on a PrivateHub the model picks one candidate, and only its steps are fetched, injected and reported', async () => {
  const model = modelAnswering('{"choice":2,"reason":"same retries"}');
  const { ports, requests, queued, sessions } = setup({ model });
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' });
  assert.match(injection, /^\[Evolution Memory\] Bound the redis retries .*\n1\. Set maxRetriesPerRequest to null\n2\. Close the client/);
  assert.equal(model.asked.length, 1);
  assert.equal(model.asked[0].model, 'small');
  assert.deepEqual(fetchedIds(requests), [idOf('2')]);
  assert.deepEqual(Object.keys(sessions.get('s').injected), [idOf('2')]);
  await turnEnded(ports, answered({ answer: 'done' }));
  assert.deepEqual(queued.map(({ report }) => report.asset_id), [idOf('2')]);
});

test('a model that finds none fitting, or that fails or answers nonsense, injects and reports nothing', async () => {
  for (const answer of ['{"choice":0,"reason":"unrelated"}', 'I would pick two', '{"choice":9}', new Error('overloaded')]) {
    const { ports, requests, queued } = setup({ model: modelAnswering(answer) });
    assert.equal((await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' })).injection, '');
    assert.deepEqual(fetchedIds(requests), []);
    await turnEnded(ports, answered({ answer: 'done' }));
    assert.equal(queued.length, 0);
  }
});

test('an unreviewed choice says so in its text', async () => {
  const { ports } = setup({ model: modelAnswering('{"choice":3}') });
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' });
  assert.match(injection, /1\. Collect the notes\n\nNobody has reviewed this one yet/);
});

test('a late choice answers its trace, which candidate and why', async () => {
  const { ports } = setup({ model: modelAnswering('{"choice":2,"reason":"same retries"}') });
  const { late, traced } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 0, keepLate: true, choiceModel: 'small' });
  assert.equal(await (await late).join(), true);
  assert.deepEqual(await traced, { outcome: 'injected', kind: 'chosen', name: 'Bound the redis retries', reason: 'same retries', eligible: 3, recalled: 3 });
});

test('without a model the agent is offered the candidates as files, and nothing counts as injected', async () => {
  const { ports, requests, queued, sessions } = setup();
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, /3 stored procedures/);
  assert.match(injection, new RegExp(`2\\. Bound the redis retries\\n   /state/offers/${idOf('2')}\\.md`));
  assert.doesNotMatch(injection, /maxRetriesPerRequest/);
  assert.deepEqual(fetchedIds(requests), [idOf('1'), idOf('2'), idOf('3')]);
  assert.deepEqual(sessions.get('s').injected ?? {}, {});
  await turnEnded(ports, answered({ answer: 'done, none was needed' }));
  assert.equal(queued.length, 0);
});

test('an offered asset the agent opened is booked into that turn and reported, the others are not', async () => {
  const { ports, queued } = setup();
  await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  const output = await ports.offers.read(idOf('2'));
  await adoptOpenedOffers(ports, { sessionId: 's', seen: () => JSON.stringify({ tool_response: output }) });
  const ended = await turnEnded(ports, answered({ answer: 'done' }));
  assert.deepEqual(queued.map(({ report }) => report.asset_id), [idOf('2')]);
  assert.match(ended.strategies[0], /^\[Evolution Memory\] Bound the redis retries/);
});

test('a host whose tool results are unseen books the offer the closing line judges', async () => {
  const { ports, queued } = setup();
  await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  await turnEnded(ports, answered({ answer: `Done.\nEvolver reuse: positive | path: shorter | tokens: saved | quality: better | asset: ${'2'.repeat(12)} — it fit` }));
  assert.deepEqual(queued.map(({ report }) => [report.asset_id, report.evidence.self_assessment.verdict]), [[idOf('2'), 'positive']]);
});

test('an offer is not repeated in the session, and one opened in a later turn is reported for that turn', async () => {
  const { ports, queued } = setup();
  await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  await turnEnded(ports, answered({ answer: 'done' }));
  assert.equal((await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 })).injection, '');
  const output = await ports.offers.read(idOf('1'));
  await adoptOpenedOffers(ports, { sessionId: 's', seen: () => output });
  await turnEnded(ports, answered({ answer: 'done' }));
  assert.equal(queued.length, 1);
  assert.match(queued[0].report.task_id ?? JSON.stringify(queued[0].report), /2/);
});

test('an agent reached through tools is offered ids, opens one through the search tool, and it is a strategy to adopt', async () => {
  const { ports, requests } = setup();
  ports.offers.by = 'tool';
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, new RegExp(`2\\. Bound the redis retries\\n   ${idOf('2')}`));
  assert.deepEqual(fetchedIds(requests), [], 'nothing is fetched before the agent asks');
  const opened = await search.run(ports, { sessionId: 's', args: idOf('2') });
  assert.equal(opened.ok, true);
  assert.deepEqual(opened.strategy.ids, [idOf('2')]);
  assert.match(opened.text, /maxRetriesPerRequest/);
  assert.equal((await search.run(ports, { sessionId: 's', args: idOf('9') })).ok, false);
});

test('a search by words on a PrivateHub answers the first hit that has steps', async () => {
  const { ports } = setup({ stepAssets: BODIES.slice(1) });
  const found = await search.run(ports, { sessionId: 's', args: 'redis retries' });
  assert.deepEqual(found.strategy.ids, [idOf('2')]);
});

test('offers a tool-result host missed at the prompt wait for its next tool result', async () => {
  const { ports, sessions } = setup();
  const { turn, sessionEpoch } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, holdForToolResult: true });
  assert.match(await takeWaitingStrategy(ports, { sessionId: 's' }), /3 stored procedures/);
  assert.equal(sessions.get('s').offered.length, 3);
  const deferred = setup();
  const opened = await promptSubmitted(deferred.ports, { sessionId: 's', prompt: 'hi', waitMs: 5_000 });
  await deferred.ports.sessions.update('s', (stored) => ({ ...stored, prompt: PROMPT }));
  await recallForToolResult(deferred.ports, { sessionId: 's', turn: opened.turn, sessionEpoch: opened.sessionEpoch });
  assert.match(await takeWaitingStrategy(deferred.ports, { sessionId: 's' }), /3 stored procedures/);
  assert.ok(turn && sessionEpoch);
});

test('the public Hub is untouched: whole assets are never put to a model, offered or asked about', async () => {
  const model = modelAnswering('{"choice":0}');
  const { ports, requests } = setup({ assets: [ASSET], model });
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' });
  assert.match(injection, /Fix flaky Redis connection retries/);
  assert.equal(model.asked.length, 0);
  assert.equal(ofPath(requests, '/proxy/status').length, 0);
});

test('a summary from the public Hub keeps to the rules it had: skipped, not offered', async () => {
  const model = modelAnswering('{"choice":1}');
  const { ports, requests } = setup({ status: { running: true, hub_source: 'default' }, model });
  assert.equal((await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' })).injection, '');
  assert.equal(model.asked.length, 0);
  assert.deepEqual(fetchedIds(requests), []);
});

test('a chosen asset whose steps the Hub does not return, or a Proxy status that fails, costs the turn only the strategy', async () => {
  const model = modelAnswering('{"choice":2}');
  const bodyless = setup({ model, stepAssets: [] });
  const { late, traced } = await promptSubmitted(bodyless.ports, { sessionId: 's', prompt: PROMPT, waitMs: 0, keepLate: true, choiceModel: 'small' });
  assert.equal(await late, null);
  assert.equal((await traced).outcome, 'without_steps');
  const { ports, requests } = setup({ model });
  const request = ports.proxy.request;
  ports.proxy.request = async (method, path, body) => (path === '/proxy/status' ? { ok: false, error: 'timed out' } : request(method, path, body));
  assert.equal((await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000, choiceModel: 'small' })).injection, '');
  assert.deepEqual(fetchedIds(requests), []);
});

test('an asset the recall brought whole is offered from what it brought, beside those fetched', async () => {
  const local = { ...ASSET, recall: { source: 'local' } };
  const { ports, requests } = setup({ assets: [...HITS, local] });
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, /4 stored procedures/);
  assert.deepEqual(fetchedIds(requests), HITS.map(({ asset_id: id }) => id));
  assert.match(await ports.offers.read(ASSET.asset_id), /maxRetriesPerRequest/);
});

const offeredTurn = async () => {
  const made = setup();
  await promptSubmitted(made.ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  return made;
};
const JUDGED = `Done.\nEvolver reuse: positive | path: shorter | tokens: saved | quality: better | asset: ${'2'.repeat(12)} — it fit`;

test('offers that cannot be saved leave the prompt its turn, with nothing offered', async () => {
  const { ports, sessions } = setup();
  ports.offers.save = async () => { throw new Error('EACCES'); };
  const { turn, injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.deepEqual([turn, injection, sessions.get('s').offered], [1, '', []]);
});

test('an offer that cannot be booked costs neither the turn\'s end nor its other reports', async () => {
  const { ports, queued } = await offeredTurn();
  await ports.sessions.update('s', (stored) => ({ ...stored, injected: { [idOf('1')]: { turn: 1, injectedAt: ports.clock.now(), strategyText: 'x' } } }));
  ports.offers.read = async () => { throw new Error('EIO'); };
  await adoptOpenedOffers(ports, { sessionId: 's', seen: () => 'evolver-asset 222222222222' });
  assert.ok(await turnEnded(ports, answered({ answer: JUDGED })));
  assert.deepEqual(queued.map(({ report }) => report.asset_id), [idOf('1')]);
});

test('an offer opened as its turn gives way to the next is booked into neither', async () => {
  const { ports, sessions } = await offeredTurn();
  const read = ports.offers.read;
  const body = await read(idOf('2'));
  ports.offers.read = async (id) => {
    await ports.sessions.update('s', (stored) => ({ ...stored, turn: stored.turn + 1 }));
    return read(id);
  };
  await adoptOpenedOffers(ports, { sessionId: 's', seen: () => body });
  assert.deepEqual(sessions.get('s').injected ?? {}, {});
});

test('bodies that miss the prompt are offered ahead, and land in the background', async () => {
  const { ports, scheduled, sessions } = setup();
  const request = ports.proxy.request;
  const landed = Promise.withResolvers();
  ports.proxy.request = async (method, path, body) => {
    if (body?.asset_ids) await landed.promise;
    return request(method, path, body);
  };
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, /3 stored procedures[\s\S]*still being fetched/);
  assert.equal(sessions.get('s').offered.length, 3);
  assert.equal(await ports.offers.read(idOf('2')), '');
  landed.resolve();
  assert.equal(await runBackgroundTasks(ports, scheduled.filter((task) => task.startsWith('offers:'))), true);
  assert.match(await ports.offers.read(idOf('2')), /1\. Set maxRetriesPerRequest to null/);
  assert.match(await ports.offers.read(idOf('3')), /Nobody has reviewed this one yet/);
});

test('a candidate the Hub refuses is left out, and the others are still offered', async () => {
  const { ports } = setup();
  const request = ports.proxy.request;
  ports.proxy.request = async (method, path, body) => (body?.asset_ids?.includes(idOf('1')) ? { ok: false, status: 400, error: 'hub 404' } : request(method, path, body));
  const { injection } = await promptSubmitted(ports, { sessionId: 's', prompt: PROMPT, waitMs: 5_000 });
  assert.match(injection, /2 stored procedures/);
  assert.doesNotMatch(injection, /Rotate the signing key/);
});

test('a session that cannot be read when a tool finishes books nothing and throws nothing', async () => {
  const { ports } = await offeredTurn();
  ports.sessions.read = async () => { throw new Error('EIO'); };
  await adoptOpenedOffers(ports, { sessionId: 's', seen: () => 'evolver-asset 222222222222' });
});
