// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';

import { createOmpModel } from '../../../hosts/omp/dist/model.mjs';

async function fixture(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const ctx = {
    model: { api: 'openai-completions', provider: 'openai', id: 'fixture', baseUrl, maxTokens: 2048 },
    sessionManager: { getSessionId: () => 'fixture-session' },
    modelRegistry: {
      getProviderBaseUrl: () => baseUrl,
      isUsingOAuth: () => false,
      resolveModelHeaders: async () => ({}),
      getProviderHeaders: async () => ({}),
      getApiKeyWithCredentialForProvider: async () => ({ credentialId: 1, apiKey: 'fixture-only-auth' }),
    },
  };
  return ctx;
}

test('Oh My Pi completes on a bound endpoint and rejects a changed account before another request', async (t) => {
  const requests = [];
  const ctx = await fixture(t, async (request, reply) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ path: request.url, auth: request.headers.authorization, body: JSON.parse(body) });
    reply.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: 'fixture', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'fixture draft' } }],
    }));
  });
  const model = createOmpModel();
  const first = model.bind(await model.snapshot(ctx));
  assert.doesNotMatch(JSON.stringify(first), /fixture-only-auth/);
  assert.deepEqual(await model.complete(first, 'fixture prompt'), { answer: 'fixture draft' });
  assert.deepEqual(requests, [{ path: '/v1/chat/completions', auth: 'Bearer fixture-only-auth', body: {
    model: 'fixture', stream: false, store: false, max_tokens: 2048, messages: [{ role: 'user', content: 'fixture prompt' }],
  } }]);

  ctx.modelRegistry.getApiKeyWithCredentialForProvider = async () => ({ credentialId: 2, apiKey: 'different-fixture-auth' });
  await assert.rejects(model.complete(first, 'later prompt'), { code: 'MODEL_UNAVAILABLE', reason: 'route_changed' });
  assert.equal(requests.length, 1);
  ctx.modelRegistry.getProviderBaseUrl = () => 'https://unselected.invalid';
  assert.equal(await model.snapshot(ctx), null);
});

test('Oh My Pi aborts in-flight background completion when the original session route closes', async (t) => {
  const entered = Promise.withResolvers();
  const ctx = await fixture(t, (_request, reply) => {
    reply.writeHead(200, { 'content-type': 'application/json' });
    reply.flushHeaders();
    entered.resolve();
  });
  const model = createOmpModel();
  const first = model.bind(await model.snapshot(ctx));
  const ending = assert.rejects(model.complete(first, 'fixture prompt'), { name: 'AbortError' });
  await entered.promise;
  model.clear();
  await ending;
});
