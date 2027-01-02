import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import plugin from '../../../hosts/kilo/dist/server.mjs';
import { PROMPT, RECIPE, RECIPE_STEPS } from '../../app/memory-ports.js';
import { fakeProxy } from '../../helpers/fake-proxy.js';
import { useProcessHome } from '../../helpers/process-home.js';

const marker = 'Kilo recall only fixture';

async function host(t, { getSession = ({ sessionID }, directory) => ({ data: { id: sessionID, directory } }),
  evidenceClient = () => ({}), ...options } = {}) {
  const proxy = await fakeProxy({
    assets: [], recipes: [{ ...RECIPE, title: marker }], stepAssets: RECIPE_STEPS, ...options,
  });
  const home = useProcessHome(proxy.env.HOME);
  const env = { EVOMAP_PROXY_PORT: proxy.env.EVOMAP_PROXY_PORT, EVOLVER_RECALL: 'on', EVOLVER_HEADLESS: '' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const started = [];
  t.after(async () => {
    await Promise.all(started.map((hooks) => hooks.dispose()));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    home.restore();
    await proxy.closeAsync();
  });
  const directory = join(proxy.env.HOME, 'workspace');
  const evidence = evidenceClient(directory);
  const client = { session: { get: async ({ path, query, signal }) => {
    assert.equal(query.directory, directory);
    assert.ok(signal instanceof AbortSignal);
    return getSession({ sessionID: path.id }, directory);
  }, messages: evidence.messages }, global: evidence.global, tool: evidence.tool };
  const start = async () => {
    const hooks = await plugin.server({ client, directory, serverUrl: new URL('http://127.0.0.1:4096') });
    started.push(hooks);
    return hooks;
  };
  return { hooks: await start(), start, proxy };
}

function user(id, text, { sessionID = 'session-a', ...part } = {}) {
  return {
    info: { role: 'user', sessionID, id },
    parts: [{ type: 'text', id: 'part-' + id, text, ...part }],
  };
}

async function submit(hooks, { info, parts }) {
  await hooks['chat.message']({ sessionID: info.sessionID }, { message: info, parts });
}

async function request(hooks, ...messages) {
  await hooks['experimental.chat.messages.transform']({}, { messages });
  return messages;
}

test('Kilo injects Recipe into the current request and leaves the stored message untouched', async (t) => {
  const { hooks, proxy } = await host(t);
  const first = user('first', PROMPT);
  await submit(hooks, first);
  assert.equal(proxy.requests.length, 0);
  const [enriched] = await request(hooks, first);
  assert.match(enriched.parts[0].text, new RegExp(marker));
  assert.equal(first.parts[0].text, PROMPT);

  const assistant = { info: { role: 'assistant', id: 'tool-call' }, parts: [] };
  const [continuation] = await request(hooks, first, assistant);
  assert.match(continuation.parts[0].text, new RegExp(marker));
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 1);

  const next = user('next', 'Hi');
  await submit(hooks, next);
  assert.deepEqual(await request(hooks, first, assistant, next), [first, assistant, next]);
  assert.ok(proxy.requests.every(({ path }) => path === '/recipe/search' || path === '/asset/fetch'));
});


test('Kilo skips tool-free messages until a matching request and ignores old Recipe after resume', async (t) => {
  const { hooks, proxy, start } = await host(t);
  const first = user('first', PROMPT);
  const second = user('second', PROMPT);
  await submit(hooks, first);
  const [firstRequest] = await request(hooks, first);
  assert.match(firstRequest.parts[0].text, new RegExp(marker));

  const resumed = await start();
  const followingUser = user('resume', PROMPT);
  assert.deepEqual(await request(resumed, first, followingUser), [first, followingUser]);
  assert.equal(proxy.requests.filter(({ path }) => path === '/recipe/search').length, 1);

  await submit(resumed, second);
  const [history, current] = await request(resumed, first, second);
  assert.equal(history.parts[0].text, PROMPT);
  assert.match(current.parts[0].text, new RegExp(marker));
  assert.deepEqual(await request(resumed, history, current), [history, current]);
});

test('Kilo ignores non-user input and never recalls for a child, foreign or unknown session', async (t) => {
  const { hooks, proxy } = await host(t, {
    getSession: ({ sessionID }, directory) => ({
      data: {
        id: sessionID === 'unknown' ? 'wrong-session' : sessionID,
        directory: sessionID === 'foreign' ? join(directory, 'other') : directory,
        parentID: sessionID === 'child' ? 'parent' : undefined,
      },
    }),
  });
  const ignored = [
    user('synthetic', PROMPT, { synthetic: true }),
    user('ignored', PROMPT, { ignored: true }),
    user('slash', '/review ' + PROMPT),
    user('expanded', PROMPT, { metadata: { kilo: { injected: { title: '/review' } } } }),
    user('child', PROMPT, { sessionID: 'child' }),
    user('foreign', PROMPT, { sessionID: 'foreign' }),
    user('unknown', PROMPT, { sessionID: 'unknown' }),
  ];
  for (const message of ignored) {
    await submit(hooks, message);
    assert.deepEqual(await request(hooks, message), [message]);
  }
  assert.deepEqual(proxy.requests, []);
});

test('Kilo discards a pending Recipe on interruption and keeps recall read-only through a passing tool', async (t) => {
  const { hooks, proxy } = await host(t, { delays: { '/recipe/search': 180 } });
  const running = user('running', PROMPT);
  await submit(hooks, running);
  const pending = request(hooks, running);
  for (let attempt = 0; attempt < 100 && !proxy.requests.length; attempt++) {
    await sleep(10);
  }
  assert.ok(proxy.requests.some(({ path }) => path === '/recipe/search'));
  hooks.event({ event: { type: 'session.drain.interrupted', properties: { sessionID: running.info.sessionID } } });
  assert.deepEqual(await pending, [running]);

  const finishedCheck = user('finished-check', PROMPT);
  await submit(hooks, finishedCheck);
  const [withRecipe] = await request(hooks, finishedCheck);
  assert.match(withRecipe.parts[0].text, new RegExp(marker));
  const { sessionID } = finishedCheck.info;
  await hooks['tool.execute.after']?.({ sessionID, callID: 'pass', tool: 'bash' }, { metadata: { exit: 0 } });
  hooks.event({ event: { type: 'session.error', properties: { sessionID, error: { name: 'MessageAbortedError' } } } });
  hooks.event({ event: { type: 'session.idle', properties: { sessionID } } });
  assert.deepEqual(await request(hooks, finishedCheck), [finishedCheck]);
  assert.ok(proxy.requests.every(({ path }) => path === '/recipe/search' || path === '/asset/fetch'));
  assert.deepEqual(readdirSync(join(proxy.env.HOME, '.evolver')), ['settings.json']);
});

test('Kilo discards a superseded lookup and does not inject into a different session', async (t) => {
  const { promise: session, resolve } = Promise.withResolvers();
  const { hooks, proxy } = await host(t, {
    getSession: async ({ sessionID }, directory) => {
      await session;
      return { data: { id: sessionID, directory } };
    },
  });
  const old = user('old', PROMPT);
  const other = user('old', PROMPT, { sessionID: 'session-b' });
  const next = user('next', 'Hi');
  await submit(hooks, old);
  const pending = request(hooks, old);
  assert.deepEqual(await request(hooks, other), [other]);
  await submit(hooks, next);
  resolve();
  assert.deepEqual(await pending, [old]);
  assert.deepEqual(await request(hooks, old, next), [old, next]);
  assert.deepEqual(proxy.requests, []);
});

test('Kilo keeps the new prompt when the previous turn goes idle', async (t) => {
  const { hooks } = await host(t);
  const previous = user('previous', PROMPT);
  await submit(hooks, previous);
  await request(hooks, previous);

  const current = user('current', PROMPT);
  await submit(hooks, current);
  const { sessionID } = current.info;
  const idle = () => hooks.event({ event: { type: 'session.idle', properties: { sessionID } } });
  const completed = (parentID) => hooks.event({ event: { type: 'message.updated', properties: {
    info: { sessionID, role: 'assistant', parentID, finish: 'stop', time: { completed: 1 } },
  } } });

  idle();
  const [withRecipe] = await request(hooks, current);
  assert.match(withRecipe.parts[0].text, new RegExp(marker));
  completed(previous.info.id);
  idle();
  assert.deepEqual(await request(hooks, current), [withRecipe]);

  completed(current.info.id);
  idle();
  assert.deepEqual(await request(hooks, current), [current]);
});

for (const missing of ['open', 'close']) {
  test(`Kilo discards without learning when native ${missing} evidence is missing`, async (t) => {
    const current = user('current', PROMPT);
    const { sessionID } = current.info;
    const connected = Promise.withResolvers();
    const complete = Promise.withResolvers();
    const consumed = Promise.withResolvers();
    let receiptReads = 0;
    const { hooks, proxy } = await host(t, { evidenceClient: (directory) => {
      const packet = (type, properties) => ({ directory, payload: { type, properties: { sessionID, ...properties } } });
      return {
        global: { async event({ signal }) { return { stream: (async function* () {
          yield packet('server.connected');
          connected.resolve();
          await complete.promise;
          if (missing === 'close') {
            yield packet('session.turn.open');
            yield packet('session.idle');
          } else {
            yield packet('message.updated', { info: { sessionID, id: 'answer', role: 'assistant', parentID: current.info.id,
              finish: 'stop', time: { completed: 1 } } });
            yield packet('session.turn.close', { reason: 'completed' });
          }
          consumed.resolve();
          if (!signal.aborted) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
        })() }; } },
        async messages() { receiptReads++; return { data: [] }; },
        tool: { async ids() { return { data: ['bash'] }; } },
      };
    } });
    await connected.promise;
    await submit(hooks, current);
    const [withRecipe] = await request(hooks, current);
    assert.match(withRecipe.parts[0].text, new RegExp(marker));

    if (missing === 'close') t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      complete.resolve();
      await consumed.promise;
      if (missing === 'close') t.mock.timers.tick(6_000);
    } finally {
      if (missing === 'close') t.mock.timers.reset();
    }
    assert.deepEqual(await request(hooks, current), [current]);
    assert.equal(receiptReads, 0);
    assert.equal(proxy.requests.some(({ path }) => path === '/asset/reuse-result'), false);
    assert.equal(existsSync(join(proxy.env.HOME, '.evolver', 'state', 'kilo-distill-ranges.json')), false);
  });
}
