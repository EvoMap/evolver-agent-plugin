import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import codex from '../../hosts/codex/profile.js';
import { createDriver } from '../../lib/agent/driver.js';
import { fileStoresOf } from '../../lib/runtime/store/file-stores.js';
import { memoryPorts, PROMPT } from '../app/memory-ports.js';

const payload = { session_id: 'session', turn_id: 'original', cwd: '/fixture', prompt: PROMPT };
const transcripts = { head: () => '', size: () => 0, readSince: () => '' };
const driverOf = (ports, profile = codex) => createDriver({ profile, ports, transcripts, lifetime: 'ephemeral', env: {} });
const submit = (driver, input = payload) => driver.handle('UserPromptSubmit', input);
const context = (reply) => reply?.hookSpecificOutput?.additionalContext ?? '';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'evolver-duplicate-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { ports, requests } = memoryPorts();
  const { sessions } = fileStoresOf({ dir, agent: 'codex-test' });
  return { ports, sessions, requests };
}

test('concurrent callbacks with the same Codex turn ID only open and recall once', { timeout: 10_000 }, async (t) => {
  const { ports, sessions, requests } = await fixture(t);
  const ready = Promise.withResolvers();
  let readers = 0;
  const readInitialTurn = async (id) => {
    const state = await sessions.read(id);
    if (++readers === 2) ready.resolve();
    await ready.promise;
    return state;
  };
  const first = driverOf({ ...ports, sessions: { ...sessions, read: readInitialTurn } });
  const duplicate = driverOf({ ...ports, sessions: { ...sessions, read: readInitialTurn } });
  const responses = await Promise.all([submit(first), submit(duplicate)]);
  assert.equal(responses.filter(context).length, 1);
  assert.equal((await sessions.read(payload.session_id)).turn, 1);
  assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 1);

  await submit(first, { ...payload, turn_id: 'next', prompt: 'A subsequent distinct prompt.' });
  assert.equal((await sessions.read(payload.session_id)).turnId, 'next');
  assert.equal((await sessions.read(payload.session_id)).turn, 2);
  assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 2);
});

test('a duplicate that already read the old state cannot close the turn opened by the first callback', { timeout: 10_000 }, async (t) => {
  const { ports, sessions, requests } = await fixture(t);
  const savedInitialState = Promise.withResolvers();
  const returnInitialState = Promise.withResolvers();
  let held = false;
  const duplicate = driverOf({
    ...ports,
    sessions: {
      ...sessions,
      async read(id) {
        const state = await sessions.read(id);
        if (!held) {
          held = true;
          savedInitialState.resolve();
          await returnInitialState.promise;
        }
        return state;
      },
    },
  });
  const pending = submit(duplicate);
  try {
    await savedInitialState.promise;
    assert.ok(context(await submit(driverOf({ ...ports, sessions }))));
  } finally {
    returnInitialState.resolve();
  }
  assert.equal(context(await pending), '');
  const stored = await sessions.read(payload.session_id);
  assert.equal(stored.open, true);
  assert.equal(stored.turn, 1);
  assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 1);
});

test('a duplicate that missed the lifecycle lock replays the stored strategy only to a per-call host', { timeout: 10_000 }, async (t) => {
  const { ports, sessions, requests } = await fixture(t);
  const beforeUpdate = Promise.withResolvers();
  const resumeUpdate = Promise.withResolvers();
  const profile = { ...codex, reply: { ...codex.reply, lifetime: 'call' } };
  const held = Object.assign(new Error('fixture lifecycle lock timed out'), { code: 'ELOCKED' });
  const errors = [];
  const duplicate = driverOf({
    ...ports,
    sessions: {
      ...sessions,
      async withSession() { throw held; },
      async update(id, mutate) {
        beforeUpdate.resolve();
        await resumeUpdate.promise;
        return sessions.update(id, mutate);
      },
    },
  }, profile);
  const pending = duplicate.handle('UserPromptSubmit', payload, { onError: (error) => errors.push(error) });
  let first;
  try {
    await beforeUpdate.promise;
    first = context(await submit(driverOf({ ...ports, sessions }, profile)));
    assert.ok(first);
  } finally {
    resumeUpdate.resolve();
  }
  assert.equal(context(await pending), first);
  assert.deepEqual(errors, [held]);
  assert.equal((await sessions.read(payload.session_id)).turn, 1);
  assert.equal(requests.filter(({ path }) => path === '/asset/fetch').length, 1);
});
