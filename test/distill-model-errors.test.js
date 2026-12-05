import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MODEL_REFUSALS, modelRefusalReason, throttleWaitMs } from '../lib/distill/model-errors.js';
import { RETRY_BASE_MS, RETRY_MAX_MS } from '../lib/distill/range.js';

const error = (message, fields = {}) => Object.assign(new Error(message), fields);

test('an allowlist refusal names the model as not allowed, whatever the gateway wraps it in', () => {
  for (const message of [
    'model "claude-sonnet-5" is not in this organization\'s allowlist',
    '403 {"error":{"message":"Model claude-sonnet-5 is not in your organization\'s allow-list","type":"permission_error"}}',
    'The model is not on the Allowlist',
    'model_not_allowed',
    'You are not allowed to use model gpt-x',
  ]) assert.equal(modelRefusalReason(error(message)), MODEL_REFUSALS.NOT_ALLOWED, message);
  assert.equal(modelRefusalReason(error('x', { code: 'model_not_allowed' })), MODEL_REFUSALS.NOT_ALLOWED);
});

test('a refused credential is an authentication refusal, by status or by words', () => {
  for (const candidate of [
    error('request failed', { status: 401 }), error('request failed', { statusCode: 403 }), error('HTTP 403 Forbidden'),
    error('Invalid API key provided'), error('incorrect API key'), error('401 Unauthorized'), error('authentication_error: bad token'),
    error('Authentication required'), error('Permission denied for this key'), error('Access denied'),
  ]) assert.equal(modelRefusalReason(candidate), MODEL_REFUSALS.AUTH_REJECTED, candidate.message);
});

test('failures that are not refusals stay ordinary failures', () => {
  for (const candidate of [
    error('socket hang up'), error('The model request timed out'), error('500 Internal Server Error'), error('overloaded'),
    error('401 for Authorization: Bearer sk-x'), error('request 4031 failed'), error(''), 'plain text', null, undefined,
    error('model not found: claude-x'), error('Reached the max retries per request limit'),
  ]) assert.equal(modelRefusalReason(candidate), null, String(candidate?.message ?? candidate));
});

test('a throttle waits for its retry-after, at least a minute and at most the retry ceiling, else the base delay', () => {
  assert.equal(throttleWaitMs(error('429 Too Many Requests, retry-after: 120')), 120_000);
  assert.equal(throttleWaitMs(error('rate limit exceeded. Retry-After: 90')), 90_000);
  assert.equal(throttleWaitMs(error('x', { status: 429, retryAfter: 300 })), 300_000);
  assert.equal(throttleWaitMs(error('No deployments available for selected model, try again in 45 seconds')), 60_000);
  assert.equal(throttleWaitMs(error('No available deployment for model, try again in 20.5s')), 60_000);
  assert.equal(throttleWaitMs(error('429 Too Many Requests', { retryAfter: 10 ** 9 })), RETRY_MAX_MS);
  assert.equal(throttleWaitMs(error('429 Too Many Requests')), RETRY_BASE_MS);
  assert.equal(throttleWaitMs(error('Rate limit reached for requests')), RETRY_BASE_MS);
  assert.equal(throttleWaitMs(error('x', { status: 429 })), RETRY_BASE_MS);
});

test('what is not throttling is not waited out', () => {
  for (const candidate of [error('socket hang up'), error('model "x" is not in this organization\'s allowlist'), error('500 Internal Server Error'), error('request 4290 failed'), error(''), null]) {
    assert.equal(throttleWaitMs(candidate), null, String(candidate?.message ?? candidate));
  }
});
