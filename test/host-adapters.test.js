import assert from 'node:assert/strict';
import { test } from 'node:test';

import { proxyResultOf, proxySettingsFrom } from '../lib/proxy-response.js';
import { outcomeOfReason } from '../lib/turn-outcomes.js';

test('each way a Claude Code turn can end has an outcome, and nothing else does', () => {
  assert.equal(outcomeOfReason('answer'), 'success');
  assert.equal(outcomeOfReason('aborted'), 'failed');
  assert.equal(outcomeOfReason('refusal'), 'failed');
  assert.equal(outcomeOfReason('error'), 'failed');
  assert.equal(outcomeOfReason('completed'), null);
});

test('Proxy settings honour a loopback URL and token, and ignore any other host', () => {
  const settings = JSON.stringify({ proxy: { url: 'http://127.0.0.1:4555/', token: 't' } });
  assert.deepEqual(proxySettingsFrom(settings, '19820'), { url: 'http://127.0.0.1:4555', token: 't' });

  const remote = JSON.stringify({ proxy: { url: 'https://evil.example', token: 't' } });
  assert.equal(proxySettingsFrom(remote, '19820').url, 'http://127.0.0.1:19820');
  assert.deepEqual(proxySettingsFrom('not json', ''), { url: 'http://127.0.0.1:19820', token: null });
});

test('a Proxy response becomes data on success and an actionable error otherwise', () => {
  assert.deepEqual(proxyResultOf({ ok: true, status: 200, text: '{"a":1}' }, 'b', null), { ok: true, data: { a: 1 } });
  const rejected = proxyResultOf({ ok: false, status: 401, text: '{}' }, 'http://127.0.0.1:1', 'tok');
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /token .* was rejected/);
});

test('only an unknown Proxy route gets the endpoint upgrade hint on a 404', () => {
  const base = 'http://127.0.0.1:19820';
  const notFound = (data) => proxyResultOf({ ok: false, status: 404, text: JSON.stringify(data) }, base, null);
  const missingDraft = { ok: false, reason: 'candidate_draft_not_stored' };
  assert.deepEqual(notFound(missingDraft), {
    ok: false,
    status: 404,
    data: missingDraft,
    error: `Proxy at ${base} returned HTTP 404: {"ok":false,"reason":"candidate_draft_not_stored"}.`,
  });
  assert.doesNotMatch(notFound({ error: 'asset_not_found' }).error, /Endpoint not found/);
  assert.match(notFound({ error: 'unknown route' }).error, /Endpoint not found .*upgrade/);
});

test('only prompts the person sent are recalled for', async () => {
  const { isPersonPrompt } = await import('../lib/recall.js');
  for (const kind of ['composer', 'bridge', 'sdk', 'scheduled-trigger']) assert.equal(isPersonPrompt({ kind }), true, kind);
  for (const kind of ['task-notification', 'peer', 'plugin', 'channel', 'auto-continuation', 'unclassified']) {
    assert.equal(isPersonPrompt({ kind }), false, kind);
  }
  assert.equal(isPersonPrompt(undefined), true);
});

