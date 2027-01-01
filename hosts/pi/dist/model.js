// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { createHmac, randomBytes } from 'node:crypto';

const APIS = new Map([['openai-completions', '/chat/completions'], ['openai-responses', '/responses']]);
const VARIANTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const REASONS = new Set(['route_unresolved', 'route_changed', 'credential_missing', 'auth_unsupported', 'unsafe_runtime']);
const CAPTURE_MS = 8_000;
const COMPLETE_MS = 90_000;
const OUTPUT_TOKENS = 1_024;
const id = (value) => typeof value === 'string' && /^[\w.@:/+-]{1,256}$/.test(value);
const unavailable = (reason) => Object.assign(new Error('The captured Pi model is unavailable'), { code: 'MODEL_UNAVAILABLE', reason });
const cleanFailure = (error) => unavailable(error?.code === 'MODEL_UNAVAILABLE' && REASONS.has(error.reason) ? error.reason : 'credential_missing');
const ordered = (value) => Array.isArray(value) ? value.map(ordered) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])])) : value;
const routeOf = (value) => JSON.stringify(ordered(value)) ?? 'null';
const sdkDefaultsOf = () => Object.fromEntries(['OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'OPENAI_CUSTOM_HEADERS']
  .map((key) => [key, process.env[key]?.trim() || null]));

function requestHeadersOf(model, auth, defaults) {
  const custom = {};
  for (const line of defaults.OPENAI_CUSTOM_HEADERS?.split('\n') ?? []) {
    const colon = line.indexOf(':');
    if (colon >= 0) custom[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  const headers = {
    authorization: 'Bearer ' + auth.apiKey,
    'openai-organization': defaults.OPENAI_ORG_ID,
    'openai-project': defaults.OPENAI_PROJECT_ID,
  };
  // Match the SDK's case-sensitive object merge before it normalizes header names.
  for (const fields of [custom, { ...model.headers, ...auth.headers }]) {
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (value !== undefined) headers[key.toLowerCase()] = value;
    }
  }
  const normalized = new Headers(Object.entries(headers).filter(([, value]) => value !== null));
  return Object.fromEntries(Object.keys(headers).map((key) => [key, normalized.get(key)]));
}

async function untilStopped(work, signal) {
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([work(), new Promise((_resolve, reject) => {
      abort = () => reject(new DOMException('Pi completion stopped', signal.reason?.name === 'TimeoutError' ? 'TimeoutError' : 'AbortError'));
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    })]);
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}

function endpointOf(model) {
  let url;
  try { url = new URL(model.baseUrl); } catch { throw unavailable('route_unresolved'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash
    || (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))) throw unavailable('unsafe_runtime');
  url.pathname = url.pathname.replace(/\/+$/, '') + APIS.get(model.api);
  return url.href;
}

async function snapshotOf(ctx, readVariant, seal) {
  const model = structuredClone(ctx?.model);
  const original = routeOf(model);
  const variant = readVariant();
  const defaults = sdkDefaultsOf();
  const registry = ctx?.modelRegistry;
  if (!id(model?.provider) || !id(model?.id) || !VARIANTS.has(variant)
    || typeof registry?.getProvider !== 'function' || typeof registry.getApiKeyAndHeaders !== 'function') {
    throw unavailable('route_unresolved');
  }
  if (!APIS.has(model.api) || !Number.isSafeInteger(model.maxTokens) || model.maxTokens <= 0
    || registry.getRegisteredNativeProvider?.(model.provider)
    || registry.getRegisteredProviderConfig?.(model.provider)?.streamSimple) throw unavailable('unsafe_runtime');
  if (registry.isUsingOAuth?.(model)) throw unavailable('auth_unsupported');
  const provider = registry.getProvider(model.provider);
  if (provider?.id !== model.provider || typeof provider.streamSimple !== 'function') throw unavailable('unsafe_runtime');
  const stream = provider.streamSimple;
  const resolved = await registry.getApiKeyAndHeaders(model);
  if (resolved?.ok !== true || typeof resolved.apiKey !== 'string' || !resolved.apiKey.trim()) throw unavailable('credential_missing');
  if (registry.isUsingOAuth?.(model)) throw unavailable('auth_unsupported');
  if (routeOf(ctx.model) !== original || readVariant() !== variant || routeOf(sdkDefaultsOf()) !== routeOf(defaults)
    || ctx.modelRegistry !== registry
    || registry.getProvider(model.provider) !== provider || provider.streamSimple !== stream) throw unavailable('route_changed');
  if (resolved.baseUrl) model.baseUrl = resolved.baseUrl;
  model.baseUrl ??= provider.baseUrl;
  const endpoint = endpointOf(model);
  const auth = structuredClone({ apiKey: resolved.apiKey, headers: resolved.headers, env: resolved.env });
  const headers = requestHeadersOf(model, auth, defaults);
  return { ctx, readVariant, provider, stream, model, endpoint, auth, headers,
    descriptor: { configDigest: seal({ model, variant, auth, defaults, providerHeaders: provider.headers }),
      selection: { providerId: model.provider, modelId: model.id, variant } } };
}

function answerOf(result, model) {
  if (result?.role !== 'assistant' || result.provider !== model.provider || result.model !== model.id
    || result.api !== model.api || result.stopReason !== 'stop' || !Array.isArray(result.content)
    || result.content.some((part) => !part || (part.type !== 'thinking' && (part.type !== 'text' || typeof part.text !== 'string')))) {
    throw new Error('Pi returned no complete answer');
  }
  const answer = result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
  if (!answer.trim() || answer.length > 1_048_576) throw new Error('Pi returned no complete answer');
  const { input, output } = result.usage ?? {};
  return { answer, ...(Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0
    && { usage: { inputTokens: input, outputTokens: output } }) };
}

function promptMatches(transcript, prompt, responses) {
  if (!Array.isArray(transcript) || transcript.length !== 1 || transcript[0]?.role !== 'user') return false;
  const { content } = transcript[0];
  if (!responses && typeof content === 'string') return content === prompt;
  return Array.isArray(content) && content.length === 1
    && content[0]?.type === (responses ? 'input_text' : 'text') && content[0].text === prompt;
}

function requestOptions(binding, prompt, signal, rejectRequest) {
  const { endpoint, model, descriptor, auth, headers } = binding;
  const maxTokens = Math.min(OUTPUT_TOKENS, model.maxTokens);
  const { variant } = descriptor.selection;
  return {
    ...structuredClone(auth), headers: { ...headers }, maxTokens, reasoning: variant === 'off' ? undefined : variant,
    cacheRetention: 'none', disableContinuation: true, signal, timeoutMs: COMPLETE_MS, maxRetries: 0,
    // A model's sampling overrides can change arbitrary request fields.
    onPayload(payload) {
      const { model: route, tools, tool_choice: toolChoice, store, input, messages, previous_response_id: previous,
        conversation, instructions, stream, max_tokens: max, max_completion_tokens: completionMax, max_output_tokens: outputMax } = payload;
      const responses = model.api === 'openai-responses';
      const cap = (responses ? [outputMax] : [completionMax, max]).filter((value) => value !== undefined);
      if (route !== model.id || (tools !== undefined && (!Array.isArray(tools) || tools.length))
        || (toolChoice !== undefined && toolChoice !== 'none') || (store !== undefined && store !== false)
        || previous !== undefined || conversation !== undefined || instructions !== undefined || stream !== true
        || !promptMatches(responses ? input : messages, prompt.toWellFormed(), responses)
        || !cap.length || cap.some((value) => !Number.isSafeInteger(value) || value <= 0 || value > maxTokens)) rejectRequest();
    },
    fetch(input, init) {
      signal.throwIfAborted();
      if (new URL(input?.url ?? input).href !== endpoint) rejectRequest();
      const outgoing = new Headers(init?.headers ?? input?.headers);
      for (const [key, value] of Object.entries(headers)) {
        if (outgoing.get(key) !== value) rejectRequest();
      }
      const transportSignal = init?.signal ?? input?.signal;
      return fetch(input, { ...init, redirect: 'error', signal: transportSignal ? AbortSignal.any([signal, transportSignal]) : signal });
    },
  };
}

/** Bind to the resident session's concrete route. Credentials stay in memory. */
export function piModel() {
  // An old process's digest cannot identify its account, and offline guesses of credentials cannot be tested.
  const sealKey = randomBytes(32);
  const seal = (value) => createHmac('sha256', sealKey).update(routeOf(value)).digest('hex');
  let captured, generation = 0;
  const active = new Set();
  const invalidate = () => {
    captured = undefined;
    for (const request of active) request.abort();
  };
  return {
    capture: true,
    async captureContext(ctx, variant = () => ctx?.thinkingLevel) {
      const attempt = ++generation;
      const readVariant = typeof variant === 'function' ? variant : () => ctx.thinkingLevel ?? variant;
      try {
        const next = await untilStopped(() => snapshotOf(ctx, readVariant, seal), AbortSignal.timeout(CAPTURE_MS));
        if (attempt !== generation) throw unavailable('route_changed');
        if (next.descriptor.configDigest === captured?.descriptor.configDigest
          && next.provider === captured.provider && next.stream === captured.stream) {
          captured.ctx = ctx;
          captured.readVariant = readVariant;
        } else { invalidate(); captured = next; }
        return structuredClone(captured.descriptor);
      } catch (error) {
        if (attempt === generation) invalidate();
        throw cleanFailure(error);
      }
    },
    configStamp: () => captured?.descriptor.configDigest ?? null,
    async complete(descriptor, prompt, stopping) {
      if (REASONS.has(descriptor?.unavailable)) throw unavailable(descriptor.unavailable);
      const binding = captured;
      if (!binding) throw unavailable('route_unresolved');
      if (routeOf(descriptor) !== routeOf(binding.descriptor)) throw unavailable('route_changed');
      const request = new AbortController();
      const timer = setTimeout(() => request.abort(new DOMException('Pi completion deadline', 'TimeoutError')), COMPLETE_MS);
      timer.unref();
      active.add(request);
      const signal = stopping ? AbortSignal.any([stopping, request.signal]) : request.signal;
      const check = async () => {
        const current = await untilStopped(
          () => snapshotOf(binding.ctx, binding.readVariant, seal).catch((error) => { throw cleanFailure(error); }), signal);
        signal.throwIfAborted();
        if (captured !== binding || current.descriptor.configDigest !== binding.descriptor.configDigest
          || current.provider !== binding.provider || current.stream !== binding.stream) throw unavailable('route_changed');
      };
      try {
        await check();
        let blocked = false;
        const rejectRequest = () => {
          blocked = true;
          throw unavailable('unsafe_runtime');
        };
        let result;
        try {
          const requestModel = structuredClone(binding.model);
          // These headers were resolved above; don't let a differently cased model field override them again.
          delete requestModel.headers;
          result = await untilStopped(() => binding.stream.call(binding.provider, requestModel, {
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }],
          }, requestOptions(binding, prompt, signal, rejectRequest)).result(), signal);
        } catch {
          signal.throwIfAborted();
          if (blocked) throw unavailable('unsafe_runtime');
          throw new Error('Pi completion failed');
        }
        if (blocked) throw unavailable('unsafe_runtime');
        await check();
        return answerOf(result, binding.model);
      } finally { clearTimeout(timer); active.delete(request); }
    },
    clear() { generation++; invalidate(); },
  };
}
