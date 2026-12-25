import assert from 'node:assert/strict';
import { test } from 'node:test';

import { modelErrorOf } from '../lib/distill/model-error.js';
import { distillModelsIn, distillModelsOf } from '../lib/distill/model-settings.js';

test('a failed model call is typed by what its host printed: rate limited with its wait, blocked with its reason, or failed', () => {
  const rows = [
    ['Anthropic 429', 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', { kind: 'rate_limited', retryAfterMs: null }],
    ['a Retry-After header in the text', 'HTTP 429 Too Many Requests (retry-after: 30)', { kind: 'rate_limited', retryAfterMs: 30_000 }],
    ['LiteLLM cooldown', 'litellm.RateLimitError: No deployments available for selected model, Try again in 60 seconds.', { kind: 'rate_limited', retryAfterMs: 60_000 }],
    ['a wait in hours', 'Error: 429 rate limit exceeded, retry after 2 hours', { kind: 'rate_limited', retryAfterMs: 7_200_000 }],
    ['OpenAI wait in ms', 'Rate limit reached for gpt-5.6 on tokens per min. Please try again in 450ms.', { kind: 'rate_limited', retryAfterMs: 450 }],
    ['an invalid key', 'Error: 401 {"error":{"message":"Authentication Error, Invalid proxy server token passed"}}', { kind: 'blocked', reason: 'auth_failed' }],
    ['a CLI not signed in', 'codex exited 1: Not logged in. Run codex login.', { kind: 'blocked', reason: 'auth_failed' }],
    ['a model off the key\'s allowlist', 'key not allowed to access model. This key can only access models=[\'small\']', { kind: 'blocked', reason: 'not_allowed' }],
    ['HTTP 403', '403 Forbidden', { kind: 'blocked', reason: 'not_allowed' }],
    ['a runtime\'s pre-request contract', Object.assign(new Error('unavailable'), { code: 'MODEL_UNAVAILABLE', reason: 'route_changed' }), { kind: 'blocked', reason: 'route_changed' }],
    ['a ZCode template the runtime cannot serve', Object.assign(new Error('unavailable'), { code: 'MODEL_UNAVAILABLE', reason: 'template_unsupported' }), { kind: 'blocked', reason: 'template_unsupported' }],
    ['a crash', 'the model process exited 1', { kind: 'failed' }],
    ['a server error', '500 Internal Server Error', { kind: 'failed' }],
  ];
  for (const [name, error, expected] of rows) assert.deepEqual(modelErrorOf(typeof error === 'string' ? new Error(error) : error), expected, name);
});

test('Evolver\'s settings name an agent\'s distill models in its session model\'s shape, ahead of the session\'s own, each once', () => {
  const settings = { proxy: { url: 'http://127.0.0.1:19820' }, distill: { models: { cli: [{ model: 'a' }, { model: 'b' }], sdk: ['a', 'b'], bad: [] } } };
  const rows = [
    ['names for an agent', distillModelsOf(distillModelsIn(settings, 'sdk'), 'b'), { models: ['a', 'b'] }],
    ['objects for an agent', distillModelsOf(distillModelsIn(settings, 'cli'), { model: 'c' }), { models: [{ model: 'a' }, { model: 'b' }, { model: 'c' }] }],
    ['none for this agent', distillModelsOf(distillModelsIn(settings, 'other'), 'c'), { models: ['c'] }],
    ['no distill section', distillModelsOf(distillModelsIn({ proxy: {} }, 'sdk'), 'c'), { models: ['c'] }],
    ['an empty list', distillModelsIn(settings, 'bad'), { error: 'distill.models.bad must list 1 to 8 models, each a name or an object of names' }],
    ['a list in place of the map', distillModelsIn({ distill: { models: ['a'] } }, 'sdk'), { error: 'distill.models must map agent names to model lists' }],
    ['the session model in another key order', distillModelsOf({ models: [{ model: 'x', effort: 'high' }] }, { effort: 'high', model: 'x' }), { models: [{ model: 'x', effort: 'high' }] }],
    ['a distill section that is no object', distillModelsIn({ distill: ['a'] }, 'sdk'), { error: 'distill must be an object holding models' }],
    ['a name where the agent records objects', distillModelsOf(distillModelsIn(settings, 'sdk'), { model: 'c' }), { error: 'distill.models entry 1 is not in this agent\'s model shape (model)' }],
  ];
  for (const [name, actual, expected] of rows) assert.deepEqual(actual, expected, name);
});
