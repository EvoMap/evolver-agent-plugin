import assert from 'node:assert/strict';
import { test } from 'node:test';

import { piModel } from '../../../hosts/pi/dist/model.js';
import { nativeModel } from './model-fixture.js';

const AMBIENT_HEADERS = ['OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_CUSTOM_HEADERS'];

function useAmbientHeaders(t, values = {}) {
  const prior = Object.fromEntries(AMBIENT_HEADERS.map((name) => [name, process.env[name]]));
  for (const name of AMBIENT_HEADERS) {
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  t.after(() => {
    for (const [name, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

test('Pi completes with the captured provider, model, account and variant in an isolated request', async (t) => {
  useAmbientHeaders(t);
  const native = nativeModel();
  const runner = piModel();
  t.after(() => runner.clear());
  const descriptor = await runner.captureContext(native.ctx);
  assert.equal(runner.configStamp(), descriptor.configDigest);
  assert.deepEqual(descriptor.selection, { providerId: 'fixture', modelId: 'fixture-model', variant: 'high' });
  assert.doesNotMatch(JSON.stringify(descriptor), /private-fixture-key|private-account|fixture\.example/);
  const prompt = 'Summarize the verified Redis range only.';
  assert.deepEqual(await runner.complete(descriptor, prompt), {
    answer: native.reply.content[0].text, usage: { inputTokens: 12, outputTokens: 3 },
  });
  assert.equal(native.calls.length, 1);
  const [{ model, context, options }] = native.calls;
  assert.deepEqual(model, native.ctx.model);
  assert.deepEqual(context.messages.map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: [{ type: 'text', text: prompt }] },
  ]);
  assert.deepEqual(context.tools ?? [], []);
  assert.equal(context.systemPrompt, undefined);
  assert.equal(options.sessionId, undefined);
  assert.equal(options.apiKey, 'private-fixture-key');
  assert.deepEqual(options.headers, {
    authorization: 'Bearer private-fixture-key', 'openai-organization': null, 'openai-project': null,
    'x-account': 'private-account',
  });
  assert.equal(options.reasoning, 'high');
  assert.ok(options.maxTokens > 0 && options.maxTokens <= model.maxTokens);
});

test('Pi dispatches no completion if the captured route or account has changed', async (t) => {
  const changes = [
    ['API key', (native) => { native.auth.apiKey = 'different-fixture-key'; }],
    ['account header', (native) => { native.auth.headers['X-Account'] = 'different-fixture-account'; }],
    ['endpoint', (native) => { native.auth.baseUrl = 'https://other.example/v1'; }],
    ['provider', (native) => { native.ctx.model.provider = 'different-provider'; }],
    ['model', (native) => { native.ctx.model.id = 'different-model'; }],
    ['variant', (native) => { native.ctx.thinkingLevel = 'low'; }],
  ];
  for (const [name, replace] of changes) await t.test(name, async (t) => {
    const native = nativeModel();
    const runner = piModel();
    t.after(() => runner.clear());
    const descriptor = await runner.captureContext(native.ctx);
    replace(native);
    await assert.rejects(runner.complete(descriptor, 'Read only on captured account'), { code: 'MODEL_UNAVAILABLE' });
    assert.deepEqual(native.calls, []);
  });
});

test('Pi blocks ambient SDK account changes before dispatching completion', async (t) => {
  for (const name of AMBIENT_HEADERS) await t.test(name, async (t) => {
    useAmbientHeaders(t, {
      OPENAI_ORG_ID: 'fixture-org-original',
      OPENAI_PROJECT_ID: 'fixture-project-original',
      OPENAI_CUSTOM_HEADERS: 'X-Fixture-Account: fixture-account-original',
    });
    const native = nativeModel();
    const runner = piModel();
    t.after(() => runner.clear());
    const descriptor = await runner.captureContext(native.ctx);
    process.env[name] = name === 'OPENAI_CUSTOM_HEADERS'
      ? 'X-Fixture-Account: fixture-account-changed' : 'fixture-account-changed';

    await assert.rejects(runner.complete(descriptor, 'Private range'), {
      code: 'MODEL_UNAVAILABLE', reason: 'route_changed',
    });
    assert.equal(native.calls.length, 0);
  });
});

test('Pi pins case-insensitive account headers with model and resolved-auth precedence', async (t) => {
  useAmbientHeaders(t, {
    OPENAI_ORG_ID: 'fixture-org-ambient',
    OPENAI_PROJECT_ID: 'fixture-project-ambient',
    OPENAI_CUSTOM_HEADERS: 'Authorization: Bearer fixture-custom\nOpenAI-Organization: fixture-org-custom\nOpenAI-Project: fixture-project-custom',
  });
  const native = nativeModel();
  native.ctx.model.headers = {
    AUTHORIZATION: 'Bearer fixture-model',
    'OpenAI-Organization': 'fixture-org-model',
    'OpenAI-Project': 'fixture-project-model',
  };
  native.auth.headers = { authorization: 'Bearer fixture-auth', 'OPENAI-ORGANIZATION': 'fixture-org-auth' };
  const runner = piModel();
  t.after(() => runner.clear());
  const descriptor = await runner.captureContext(native.ctx);
  await runner.complete(descriptor, 'Private range');
  const [{ model, options }] = native.calls;
  assert.equal(model.headers, undefined, 'the normalized account headers have one pinned source');
  assert.deepEqual(options.headers, {
    authorization: 'Bearer fixture-auth',
    'openai-organization': 'fixture-org-auth',
    'openai-project': 'fixture-project-model',
  });
});

test('Pi rejects mismatched transport account headers before fetch and accepts its pinned header set', async (t) => {
  for (const bad of [true, false]) await t.test(bad ? 'changed account' : 'same account', async (t) => {
    useAmbientHeaders(t);
    const native = nativeModel();
    const fetchCalls = [];
    t.mock.method(globalThis, 'fetch', async (...args) => {
      fetchCalls.push(args);
      return new Response('{}', { status: 200 });
    });
    native.provider.streamSimple = (model, _context, options) => ({
      result: async () => {
        const headers = new Headers(Object.fromEntries(Object.entries(options.headers).filter(([, value]) => value !== null)));
        if (bad) headers.set('AUTHORIZATION', 'Bearer fixture-other-account');
        await options.fetch(model.baseUrl + '/chat/completions', { headers });
        return native.reply;
      },
    });
    const runner = piModel();
    t.after(() => runner.clear());
    const descriptor = await runner.captureContext(native.ctx);
    if (bad) {
      await assert.rejects(runner.complete(descriptor, 'Private range'), {
        code: 'MODEL_UNAVAILABLE', reason: 'unsafe_runtime',
      });
      assert.equal(fetchCalls.length, 0);
    } else {
      await runner.complete(descriptor, 'Private range');
      assert.equal(fetchCalls.length, 1);
    }
  });
});

test('Pi accepts captured account headers after native HTTP whitespace normalization', async (t) => {
  useAmbientHeaders(t);
  const native = nativeModel();
  native.auth.headers = { 'X-Account': ' fixture-account ' };
  const fetchCalls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => {
    fetchCalls.push(args);
    return new Response('{}', { status: 200 });
  });
  native.provider.streamSimple = (model, _context, options) => ({
    result: async () => {
      const headers = new Headers(Object.fromEntries(Object.entries(options.headers).filter(([, value]) => value !== null)));
      assert.equal(headers.get('x-account'), 'fixture-account');
      await options.fetch(model.baseUrl + '/chat/completions', { headers });
      return native.reply;
    },
  });
  const runner = piModel();
  t.after(() => runner.clear());
  const descriptor = await runner.captureContext(native.ctx);
  await runner.complete(descriptor, 'Private range');
  assert.equal(fetchCalls.length, 1);
});

test('Pi rejects a successful answer if authentication changes during the completion', async (t) => {
  const native = nativeModel();
  const runner = piModel();
  t.after(() => runner.clear());
  const stream = native.provider.streamSimple;
  native.provider.streamSimple = (...args) => {
    const completion = stream(...args);
    return { result: async () => {
      native.auth.apiKey = 'different-fixture-key';
      return completion.result();
    } };
  };
  const descriptor = await runner.captureContext(native.ctx);
  await assert.rejects(runner.complete(descriptor, 'Read only on captured account'), { code: 'MODEL_UNAVAILABLE' });
  assert.equal(native.calls.length, 1);
  assert.equal(native.calls[0].options.apiKey, 'private-fixture-key');
});

test('Pi keeps saved account proofs opaque and will not use a proof from another runtime', async (t) => {
  const native = nativeModel();
  const original = piModel();
  const reopened = piModel();
  t.after(() => { original.clear(); reopened.clear(); });
  const proof = await original.captureContext(native.ctx);
  const fresh = await reopened.captureContext(native.ctx);
  assert.deepEqual(fresh.selection, proof.selection);
  assert.notEqual(fresh.configDigest, proof.configDigest);
  await assert.rejects(reopened.complete(proof, 'Read only on captured account'), {
    code: 'MODEL_UNAVAILABLE', reason: 'route_changed',
  });
  assert.deepEqual(native.calls, []);
});

test('Pi refuses unsupported authentication, transports and unsafe endpoints before model dispatch', async (t) => {
  const cases = [
    ['OAuth', (native) => { native.ctx.modelRegistry.isUsingOAuth = () => true; }, 'auth_unsupported'],
    ['registered native transport', (native) => { native.ctx.modelRegistry.getRegisteredNativeProvider = () => ({}); }],
    ['custom transport', (native) => {
      native.ctx.modelRegistry.getRegisteredProviderConfig = () => ({ streamSimple() {} });
    }],
    ['unsupported API', (native) => { native.ctx.model.api = 'anthropic-messages'; }],
    ...['http://remote.example/v1', 'https://user:secret@fixture.example/v1',
      'https://fixture.example/v1?account=other', 'https://fixture.example/v1#other']
      .map((endpoint) => [endpoint, (native) => { native.ctx.model.baseUrl = endpoint; }]),
  ];
  for (const [name, configure, reason = 'unsafe_runtime'] of cases) await t.test(name, async (t) => {
    const native = nativeModel();
    configure(native);
    const runner = piModel();
    t.after(() => runner.clear());
    await assert.rejects(runner.captureContext(native.ctx), { code: 'MODEL_UNAVAILABLE', reason });
    assert.equal(runner.configStamp(), null);
    assert.equal(native.calls.length, 0);
  });
});

test('Pi Responses accepts only the isolated prompt and dispatches no injected history', async (t) => {
  for (const history of [false, true]) await t.test(history ? 'reject history' : 'isolated prompt', async (t) => {
    useAmbientHeaders(t);
    const native = nativeModel();
    native.ctx.model.api = native.reply.api = 'openai-responses';
    let dispatched = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      dispatched++;
      return new Response('{}', { status: 200 });
    });
    native.provider.streamSimple = (model, context, options) => ({
      result: async () => {
        assert.deepEqual(context.messages.map(({ role, content }) => ({ role, content })), [
          { role: 'user', content: [{ type: 'text', text: 'Private range' }] },
        ]);
        assert.deepEqual(context.tools ?? [], []);
        const input = [{ role: 'user', content: [{ type: 'input_text', text: 'Private range' }] }];
        if (history) input.unshift({ role: 'assistant', content: [{ type: 'output_text', text: 'Earlier answer' }] });
        options.onPayload({ model: model.id, input, stream: true, store: false, max_output_tokens: options.maxTokens });
        const headers = new Headers(Object.fromEntries(Object.entries(options.headers).filter(([, value]) => value !== null)));
        await options.fetch(model.baseUrl + '/responses', { headers });
        return native.reply;
      },
    });
    const runner = piModel();
    t.after(() => runner.clear());
    const descriptor = await runner.captureContext(native.ctx);
    if (history) {
      await assert.rejects(runner.complete(descriptor, 'Private range'), { code: 'MODEL_UNAVAILABLE', reason: 'unsafe_runtime' });
      assert.equal(dispatched, 0);
    } else {
      assert.equal((await runner.complete(descriptor, 'Private range')).answer, native.reply.content[0].text);
      assert.equal(dispatched, 1);
    }
  });
});

test('Pi refuses a provider payload that changes its route or adds tools, history or persistent storage', async (t) => {
  const changes = [
    { model: 'unselected-model' },
    { tools: [{ type: 'function', function: { name: 'bash' } }] },
    { messages: [{ role: 'system', content: 'Old instructions' }, { role: 'user', content: 'Private range' }] },
    { messages: [{ role: 'user', content: 'Different text' }] },
    { stream: false },
    { store: true },
    { max_tokens: 12_000 },
  ];
  for (const changed of changes) {
    const native = nativeModel();
    const runner = piModel();
    t.after(() => runner.clear());
    native.provider.streamSimple = (_model, _context, options) => {
      options.onPayload({
        model: native.ctx.model.id, messages: [{ role: 'user', content: 'Private range' }], stream: true, max_tokens: 100, ...changed,
      });
      assert.fail('The altered provider payload reached dispatch');
    };
    const descriptor = await runner.captureContext(native.ctx);
    await assert.rejects(runner.complete(descriptor, 'Private range'), { code: 'MODEL_UNAVAILABLE', reason: 'unsafe_runtime' });
  }
});

test('Pi rejects completion that did not finish on the captured model and drops native errors that contain credentials', async (t) => {
  const native = nativeModel();
  const runner = piModel();
  t.after(() => runner.clear());
  const stream = native.provider.streamSimple;
  let providerFailed = false;
  native.provider.streamSimple = (...args) => {
    if (!providerFailed) return stream(...args);
    return { result: async () => {
      throw new Error('Authorization private-fixture-key private-account');
    } };
  };
  const descriptor = await runner.captureContext(native.ctx);
  native.reply.model = 'unselected-model';
  await assert.rejects(runner.complete(descriptor, 'Read only on captured account'));
  providerFailed = true;
  await assert.rejects(runner.complete(descriptor, 'Read only on captured account'), (error) => {
    assert.doesNotMatch(String(error.stack) + JSON.stringify(error), /private-fixture-key|private-account/);
    return true;
  });
});

test('Pi interrupts its native request on cancellation or shutdown and ignores a late answer', async (t) => {
  for (const stop of ['caller', 'shutdown']) await t.test(stop, { timeout: 2000 }, async (t) => {
    const native = nativeModel();
    const runner = piModel();
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const result = Promise.withResolvers();
    native.provider.streamSimple = (_model, _context, { signal }) => {
      started.resolve(signal);
      return { result: () => result.promise };
    };
    t.after(() => {
      runner.clear();
      result.resolve(native.reply);
    });
    const descriptor = await runner.captureContext(native.ctx);
    const pending = runner.complete(descriptor, 'Private range', controller.signal);
    const outcome = assert.rejects(pending, { name: 'AbortError' });
    const signal = await started.promise;
    if (stop === 'caller') controller.abort();
    else runner.clear();
    assert.equal(signal.aborted, true);
    await outcome;
    result.resolve(native.reply);
  });
});
