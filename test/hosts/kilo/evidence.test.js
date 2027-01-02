import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { observeEvidence, recordOf } from '../../../hosts/kilo/dist/evidence.mjs';

const sessionID = 'session-1';
const turnID = 'turn-2';
const assistantID = 'assistant-terminal';
const otherAssistant = 'assistant-tools';
const infoOf = (id, fields) => ({ id, sessionID, ...fields });
const toolOf = (tool, callID, start, end, fields = {}) => ({
  type: 'tool', tool, callID, sessionID, messageID: otherAssistant,
  state: { status: 'completed', input: { command: 'node --test retry.test.cjs' }, time: { start, end },
    metadata: { exit: 0 }, output: '1 passed', ...fields },
});
const historyOf = (...parts) => [
  { info: infoOf(turnID, { role: 'user' }), parts: [] },
  { info: infoOf(otherAssistant, { role: 'assistant', parentID: turnID, time: { completed: 20 } }), parts },
  { info: infoOf(assistantID, { role: 'assistant', parentID: turnID, finish: 'stop', time: { completed: 21 } }),
    parts: [{ type: 'text', text: 'The retry test verified bounded retries.' }] },
];
const directory = resolve('fixture');
const read = (history) => recordOf(history, { sessionID, turnID, assistantID, directory });

test('Kilo reads the native receipt and terminal answer from the same turn only', () => {
  const history = historyOf(toolOf('bash', 'verified', 10, 14));
  const { notes, answer } = read(history);
  assert.deepEqual(notes.map(({ callId, exit, running }) => ({ callId, exit, running })), [
    { callId: 'verified', exit: undefined, running: true },
    { callId: 'verified', exit: 0, running: undefined },
  ]);
  assert.match(answer, /verified bounded retries/);
  assert.equal(read([...history, { info: infoOf('newer', { role: 'user' }), parts: [] }]), null);
  assert.equal(read(historyOf(toolOf('bash', 'fake', 10, 14, { metadata: { exit: '0' } }))), null);
  assert.equal(read(historyOf(toolOf('bash', 'elsewhere', 10, 14,
    { input: { command: 'node --test retry.test.cjs', workdir: resolve('foreign') } }))), null);
});

test('Kilo never treats an earlier passing test as verification of later or overlapping tool changes', () => {
  const pass = toolOf('bash', 'early', 5, 9);
  const laterEdit = toolOf('edit', 'later-edit', 10, 12);
  const overlapping = toolOf('edit', 'overlap', 3, 8);
  assert.equal(read(historyOf(pass, laterEdit)), null);
  assert.equal(read(historyOf(pass, overlapping)), null);
  assert.ok(read(historyOf(pass, laterEdit, toolOf('bash', 'fresh', 13, 16))));
});

test('Kilo redacts multiline credentials before taking the bounded tool output tail', () => {
  const output = [
    '-----BEGIN PRIVATE KEY-----',
    ...Array.from({ length: 24 }, () => 'synthetic-private-fixture'),
    '-----END PRIVATE KEY-----',
    'Retry check passed.',
  ].join('\n');
  const record = read(historyOf(toolOf('bash', 'redacted', 10, 14, { output })));
  assert.match(record.notes[1].output, /\[redacted\]/);
  assert.doesNotMatch(record.notes[1].output, /synthetic-private-fixture/);
});

test('Kilo ignores a preceding close and verifies only a unique native Bash tool', async () => {
  const messages = historyOf(toolOf('bash', 'verified', 10, 14));
  for (const ids of [['read', 'bash'], ['bash', 'bash']]) {
    const turn = { messageID: turnID, confirmed: true, controller: new AbortController() };
    const finished = [];
    const packet = (type, properties = {}) => ({ directory, payload: { type, properties: { sessionID, ...properties } } });
    const { promise, resolve: done } = Promise.withResolvers();
    const watch = observeEvidence({
      directory, serverUrl: new URL('http://127.0.0.1:4096'),
      client: {
        global: { async event() { return { stream: (async function* () {
          yield packet('server.connected');
          yield packet('session.turn.close', { reason: 'completed' });
          yield packet('session.turn.open');
          yield packet('message.updated', { info: messages.at(-1).info });
          yield packet('session.turn.close', { reason: 'completed' });
        })() }; } },
        session: { async messages() { return { data: messages }; } },
        tool: { async ids() { return { data: ids }; } },
      },
      turnOf: (id) => id === sessionID ? turn : null,
      finish: async (_id, _turn, record) => { finished.push(record); },
      disconnected: done,
    });
    const timer = setTimeout(done, 1_000);
    try {
      await promise;
      assert.equal(finished.length, 1);
      assert.equal(Boolean(finished[0]), ids[0] === 'read');
    } finally {
      clearTimeout(timer);
      watch.close();
    }
  }
});

test('Kilo retries failed and interrupted SSE subscriptions without using a late terminal receipt', async () => {
  const messages = historyOf(toolOf('bash', 'verified', 10, 14));
  const newTurn = () => ({ messageID: turnID, confirmed: true, controller: new AbortController() });
  const interrupted = { ...newTurn(), confirmed: false };
  const recovered = newTurn();
  const packet = (type, properties = {}) => ({ directory, payload: { type, properties: { sessionID, ...properties } } });
  const { promise: verified, resolve: done } = Promise.withResolvers();
  const finished = [];
  const readiness = [];
  const connections = [];
  let turn = null;
  const watch = observeEvidence({
    directory, serverUrl: new URL('http://127.0.0.1:4096'),
    client: {
      global: { async event({ signal, onSseError }) {
        connections.push(signal);
        if (connections.length === 1) throw new Error('SSE endpoint not ready');
        turn = connections.length === 2 ? interrupted : recovered;
        return { stream: (async function* () {
          yield packet('server.connected');
          readiness.push(watch.ready());
          if (turn === recovered) {
            turn = interrupted;
            turn.confirmed = true;
            yield packet('session.turn.close', { reason: 'completed' });
            turn = recovered;
          }
          yield packet('session.turn.open');
          yield packet('message.updated', { info: messages.at(-1).info });
          if (turn === interrupted) {
            onSseError(new Error('SSE connection dropped'));
            readiness.push(watch.ready());
          }
          yield packet('session.turn.close', { reason: 'completed' });
          if (signal.aborted) return;
          await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        })() };
      } },
      session: { async messages() { return { data: messages }; } },
      tool: { async ids() { return { data: ['bash'] }; } },
    },
    turnOf: (id) => id === sessionID ? turn : null,
    finish: async (_id, observed, record) => {
      finished.push({ observed, record });
      if (observed === recovered) done();
    },
    disconnected: () => { turn = null; },
  });
  const deadline = new AbortController();
  try {
    await Promise.race([verified, sleep(5_000, undefined, { signal: deadline.signal }).then(() => {
      assert.fail('Kilo did not verify a turn on a recovered SSE connection');
    })]);
    assert.deepEqual(readiness, [true, false, true]);
    assert.equal(finished.length, 1);
    assert.equal(finished[0].observed, recovered);
    assert.equal(finished[0].record.notes.at(-1).exit, 0);
  } finally {
    deadline.abort();
    watch.close();
  }
  assert.ok(connections.every((signal) => signal.aborted));
  assert.equal(watch.ready(), false);
});
