import assert from 'node:assert/strict';
import { test } from 'node:test';

import { promptSubmitted } from '../../lib/app/prompt.js';
import { toolFinished } from '../../lib/app/tool-result.js';
import { turnEnded } from '../../lib/app/turn-end.js';
import { reusedAssetIdsOf } from '../../lib/distill/request.js';
import { endedTurnSummaryOf } from '../../lib/turn-summary.js';
import { ASSET, memoryPorts, PROMPT } from './memory-ports.js';

const sessionId = 'unused';
const answer = 'Tests passed.\nEvolver reuse: unused | path: same | tokens: same | quality: same';
const prompt = (ports, text = PROMPT) => promptSubmitted(ports, { sessionId, prompt: text, waitMs: 5000 });

test('an unused strategy settles once without earning savings, retention, follow-ups or lineage', async () => {
  const { ports, queued, retained } = memoryPorts();
  await prompt(ports);
  await toolFinished(ports, { sessionId, note: { kind: 'shell', command: 'npm test', exit: 0 } });
  const ended = await turnEnded(ports, { sessionId, reason: 'answer', answer });
  assert.equal(ended.record.checks.at(-1).failed, false);
  assert.equal(queued[0].report.evidence.applied, 'unused');
  const summary = endedTurnSummaryOf(ended, { usage: { input_tokens: 1000 } });
  assert.match(summary, /unused/);
  assert.doesNotMatch(summary, /tokens saved|check passed/);
  assert.deepEqual(retained.flatMap((entry) => entry.reuses), []);
  const session = await ports.sessions.read(sessionId);
  assert.deepEqual(reusedAssetIdsOf(session, { turns: [{ turn: 1 }] }), []);
  assert.equal((await prompt(ports, 'Thanks, perfect!')).injection, '');
  assert.equal((await prompt(ports)).injection, '');
  assert.deepEqual(queued.map(({ report }) => report.task_id), ['testagent:unused:1']);
});

test('reset while saving the opt-out discards the old turn before enqueue', async () => {
  const { ports, queued, retained } = memoryPorts();
  await prompt(ports);
  const { read, update } = ports.sessions;
  const { sessionEpoch } = await read(sessionId);
  ports.sessions.update = async (id, mutate) => {
    if ((await read(id)).settling) await update(id, () => ({ sessionEpoch: sessionEpoch + 1, turn: 0 }));
    return update(id, mutate);
  };
  assert.equal(await turnEnded(ports, { sessionId, reason: 'answer', answer }), null);
  assert.equal((await read(sessionId)).sessionEpoch, sessionEpoch + 1);
  assert.deepEqual(queued, []);
  assert.deepEqual(retained, []);
});

test('an unordered turn defers the report but keeps its explicit opt-out', async () => {
  const { ports, queued } = memoryPorts();
  await prompt(ports);
  const take = ports.notes.take;
  ports.notes.take = async (...args) => ({ ...await take(...args), ordered: false });
  await turnEnded(ports, { sessionId, reason: 'answer', answer });
  assert.equal(queued.length, 0);
  ports.notes.take = take;
  await prompt(ports);
  await toolFinished(ports, { sessionId, note: { kind: 'shell', command: 'npm test', exit: 0 } });
  await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.' });
  assert.deepEqual(queued.map(({ report }) => [report.task_id, report.evidence.applied, report.evidence.tier]),
    [['testagent:unused:1', 'unused', 'none']]);
});

test('retry after an interrupted enqueue cannot credit an unused injection to the following turn', async () => {
  const next = { ...ASSET, asset_id: 'sha256:' + 'b'.repeat(64), short_title: 'Another strategy' };
  const { ports, queued, retained } = memoryPorts({ assets: [ASSET, next] });
  await prompt(ports);
  const enqueue = ports.reports.enqueue;
  ports.reports.enqueue = async () => { throw new Error('queue offline'); };
  await assert.rejects(turnEnded(ports, { sessionId, reason: 'answer', answer }), /queue offline/);
  ports.reports.enqueue = enqueue;
  await prompt(ports);
  await toolFinished(ports, { sessionId, note: { kind: 'shell', command: 'npm test', exit: 0 } });
  const ended = await turnEnded(ports, { sessionId, reason: 'answer', answer: 'Done.\nEvolver reuse: positive' });
  assert.deepEqual(queued.map(({ report }) => [report.asset_id, report.outcome, report.evidence.applied]),
    [[ASSET.asset_id, 'mismatched', 'unused'], [next.asset_id, 'success', 'used']]);
  assert.deepEqual(retained.flatMap((entry) => entry.reuses.map((reuse) => reuse.assetId)), [next.asset_id]);
  const summary = endedTurnSummaryOf(ended, { usage: { input_tokens: 1000 } });
  assert.match(summary, /unused/);
  assert.match(summary, /last check passed.*tokens saved/);
});
