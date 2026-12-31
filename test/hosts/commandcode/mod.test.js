// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

import install from '../../../hosts/commandcode/dist/evolver.mjs';
import { PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { fakeProxy } from '../../helpers/fake-proxy.js';

const marker = 'Command Code recall fixture';
const user = (messageId, text, source = 'user') => ({
  role: 'user', meta: { messageId, source }, content: [{ type: 'text', text }],
});
const old = user('first', PROMPT);
const result = { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'test-call', content: 'pass' }] };
const next = user('next', 'Hi');

function load(proxy) {
  const session = {};
  let hooks;
  install({ session, hooks: (registered) => { hooks = registered; } }, { env: { ...proxy.env, EVOLVER_RECALL: 'on' } });
  hooks.onSessionStart();
  function start(messages, { typed, id = 'interactive-session', owner = session } = {}) {
    if (typed !== undefined) hooks.transformInput({ text: typed });
    const controller = new AbortController();
    const ctx = { cwd: proxy.env.HOME, signal: controller.signal, session: owner };
    const state = { sessionId: id, messages };
    assert.equal(hooks.onTurnStart({ state, turnNumber: 1 }, ctx), state);
    return {
      context: (history = messages) => hooks.transformContext({ messages: history, state, signal: ctx.signal }, ctx),
      stop(reason) {
        hooks.onRunEnd({ state, result: { stopReason: reason } }, ctx);
      },
      abort: () => controller.abort(),
    };
  }
  return { start, hooks };
}

async function fixture(t, options = {}) {
  const proxy = await fakeProxy({ assets: [], recipes: [{ ...RECIPE, title: marker }], stepAssets: RECIPE_STEPS, ...options });
  t.after(() => proxy.closeAsync());
  return proxy;
}

test('Command Code recalls once for the typed prompt and copies only its request message', async (t) => {
  const proxy = await fixture(t);
  const { start } = load(proxy);
  const transcript = [old];
  const run = start(transcript, { typed: PROMPT });
  const first = await run.context();
  assert.equal(first[0].content[0].text, PROMPT);
  assert.ok(first[0].content[1].text.includes(marker));
  assert.deepEqual(transcript, [user('first', PROMPT)]);

  const continued = await run.context([old, result]);
  assert.deepEqual(continued, [first[0], result]);
  assert.equal(continued[1], result);
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 1);
  assert.ok(proxy.requests.every(({ client }) => client['x-evomap-client-agent'] === 'commandcode'));
});

test('Command Code does not reuse a Recipe on a new prompt, a subagent, or a resumed run', async (t) => {
  const proxy = await fixture(t);
  const { start, hooks } = load(proxy);
  hooks.transformInput({ text: PROMPT });
  const child = start([user('child', PROMPT)], { id: 'subagent:fixture', owner: {} });
  assert.deepEqual(await child.context(), [user('child', PROMPT)]);
  child.stop('end_turn');

  const run = start([old]);
  assert.ok((await run.context())[0].content[1].text.includes(marker));
  const sameText = [old, user('identical-later', PROMPT, 'steering')];
  assert.equal(await run.context(sameText), sameText);
  const mixed = [old, { ...next, content: [...next.content, ...result.content] }];
  assert.equal(await run.context(mixed), mixed);
  run.stop('end_turn');
  const later = [old, result, next];
  assert.equal(await start(later, { typed: 'Hi' }).context(), later);
  const resumed = load(proxy);
  const history = [old, result];
  assert.equal(await resumed.start(history).context(), history);
  assert.equal(await resumed.start(later, { typed: 'Hi' }).context(), later);
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 1);
});

test('Command Code leaves no report or candidate after a passing tool result and Esc', async (t) => {
  const proxy = await fixture(t);
  const { start } = load(proxy);
  const run = start([old], { typed: PROMPT });
  assert.ok((await run.context())[0].content[1].text.includes(marker));
  const afterTest = [old, result];
  assert.ok((await run.context(afterTest))[0].content[1].text.includes(marker));
  run.abort();
  run.stop('interrupted');
  assert.equal(await run.context(afterTest), afterTest);

  const resumed = [old, result, next];
  assert.equal(await start(resumed, { typed: 'Hi' }).context(), resumed);
  assert.deepEqual(proxy.requests.map(({ path }) => path).sort(), ['/asset/fetch', '/asset/fetch', '/recipe/search']);
  assert.equal(existsSync(join(proxy.env.HOME, '.evolver', 'state')), false);
});

test('Command Code discards a pending recall on session replacement', async (t) => {
  const proxy = await fixture(t, { delays: { '/recipe/search': 500 } });
  const { start, hooks } = load(proxy);
  const transcript = [old];
  const previous = start(transcript, { typed: PROMPT });
  const pending = previous.context();
  for (let attempt = 0; !proxy.requests.length && attempt < 50; attempt++) await delay(10);
  assert.equal(proxy.requests[0]?.path, '/recipe/search');

  hooks.onSessionEnd();
  hooks.onSessionStart();
  const later = [user('new-session-first', PROMPT)];
  const current = start(later, { typed: PROMPT, id: 'new-session' });
  previous.stop('interrupted');
  assert.equal(await pending, transcript);
  assert.ok((await current.context())[0].content[1].text.includes(marker));
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 2);
});
