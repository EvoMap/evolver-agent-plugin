// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { createHmac, randomBytes } from 'node:crypto';

const API = 'openai-completions';
const unavailable = (reason) => Object.assign(new Error('The Oh My Pi model route is unavailable'), {
  code: 'MODEL_UNAVAILABLE', reason,
});

function endpointOf(value) {
  const url = new URL(value);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname)))
    || url.username || url.password || url.search || url.hash || value.includes('.openai.azure.com')) throw unavailable('route_unresolved');
  url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
  return url.href;
}

async function jsonBody(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Oh My Pi completion returned no response');
  let bytes = 0;
  let text = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error('Oh My Pi completion exceeded the response limit');
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
}

export function createOmpModel() {
  const secret = randomBytes(32);
  const active = new Set();
  let binding;
  const stop = () => { for (const controller of active) controller.abort(); };
  async function read(ctx, signal) {
    const model = ctx?.model;
    const registry = ctx?.modelRegistry;
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    // The pinned OMP OpenAI transport uses the explicit model endpoint for this provider. Other providers may rewrite it.
    if (!sessionId || model?.api !== API || model.provider !== 'openai' || model.reasoning || !model.id
      || !Number.isSafeInteger(model.maxTokens) || model.maxTokens <= 0 || model.accountAccess
      || typeof model.baseUrl !== 'string' || registry?.getProviderBaseUrl?.(model.provider) !== model.baseUrl
      || registry?.isUsingOAuth?.(model) !== false || typeof registry.resolveModelHeaders !== 'function'
      || typeof registry.getProviderHeaders !== 'function') throw unavailable('auth_unsupported');
    const { provider, id, baseUrl, maxTokens } = model;
    const endpoint = endpointOf(baseUrl);
    if (Object.keys(await registry.resolveModelHeaders(model, signal) ?? {}).length
      || Object.keys(await registry.getProviderHeaders(provider) ?? {}).length) throw unavailable('auth_unsupported');
    const auth = await registry.getApiKeyWithCredentialForProvider?.(provider, sessionId, { baseUrl, modelId: id, signal });
    if (!auth || !Number.isSafeInteger(auth.credentialId) || auth.credentialId <= 0
      || typeof auth.apiKey !== 'string' || !/^[!-~]{1,2048}$/.test(auth.apiKey)) throw unavailable('credential_missing');
    if (ctx.model !== model || ctx.sessionManager?.getSessionId?.() !== sessionId || registry.isUsingOAuth(model)) throw unavailable('route_changed');
    const configDigest = createHmac('sha256', secret).update(JSON.stringify([sessionId, provider, id, endpoint, maxTokens, auth.credentialId, auth.apiKey])).digest('hex');
    return { ctx, endpoint, maxTokens, auth, descriptor: { configDigest, selection: { providerId: provider, modelId: id } } };
  }
  return {
    capture: true,
    // HTTP routes without a stored credential ID cannot prove the foreground account. Keep their candidate for review.
    async snapshot(ctx) {
      try { return await read(ctx, AbortSignal.timeout(2_000)); } catch { return null; }
    },
    bind(route) {
      if (binding?.descriptor.configDigest !== route.descriptor.configDigest) stop();
      binding = route;
      return route.descriptor;
    },
    stop,
    clear() { binding = undefined; stop(); },
    async complete(descriptor, prompt, stopping) {
      const original = binding;
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000), ...(stopping ? [stopping] : [])]);
      const checked = async () => {
        signal.throwIfAborted();
        if (descriptor?.unavailable) throw unavailable(descriptor.unavailable);
        if (!original || original.descriptor.configDigest !== descriptor?.configDigest) throw unavailable('route_changed');
        const current = await read(original.ctx, signal).catch(() => { throw unavailable('route_changed'); });
        if (binding !== original || current.descriptor.configDigest !== descriptor.configDigest) throw unavailable('route_changed');
        signal.throwIfAborted();
        return current;
      };
      active.add(controller);
      try {
        const { endpoint, maxTokens, auth, descriptor: { selection } } = await checked();
        const model = selection.modelId;
        const response = await fetch(endpoint, {
          method: 'POST', redirect: 'error', signal,
          headers: { authorization: 'Bearer ' + auth.apiKey, 'content-type': 'application/json' },
          body: JSON.stringify({ model, stream: false, store: false, max_tokens: Math.min(2_048, maxTokens),
            messages: [{ role: 'user', content: prompt }] }),
        }).catch(() => { signal.throwIfAborted(); throw new Error('Oh My Pi completion failed'); });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Oh My Pi completion HTTP ' + response.status);
        }
        const data = await jsonBody(response).catch(() => { signal.throwIfAborted(); throw new Error('Oh My Pi completion returned invalid JSON'); });
        await checked();
        const choice = data?.choices?.length === 1 ? data.choices[0] : null;
        const message = choice?.message;
        if (data?.model !== model || choice?.finish_reason !== 'stop' || message?.role !== 'assistant'
          || (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0))
          || message.function_call != null || typeof message.content !== 'string' || !message.content.trim()
          || message.content.includes(auth.apiKey)) throw new Error('Oh My Pi returned no complete answer on the captured model');
        return { answer: message.content };
      } finally { active.delete(controller); }
    },
  };
}
