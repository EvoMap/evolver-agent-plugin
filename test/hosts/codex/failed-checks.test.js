import assert from 'node:assert/strict';
import { test } from 'node:test';

import codex from '../../../hosts/codex/profile.js';
import { createDriver } from '../../../lib/agent/driver.js';
import { runBackgroundTasks } from '../../../lib/app/background.js';
import { settingsOf } from '../../../lib/runtime/settings.js';
import { endedTurnSummaryOf } from '../../../lib/turn-summary.js';
import { promptSubmitted } from '../../../lib/app/prompt.js';
import { ASSET, PROMPT, memoryPorts } from '../../app/memory-ports.js';

const at = { session_id: 's', turn_id: 't', cwd: '/project' };
const failed = 'AssertionError: redis retries exhausted';
async function opened(local = [ASSET]) {
  const memory = memoryPorts();
  const { ports } = memory;
  await promptSubmitted({ ...ports, settings: { recall: false } }, { sessionId: 's', turnId: 't', prompt: PROMPT });
  ports.settings = { recall: true };
  const calls = [];
  const remote = ports.proxy.request;
  ports.proxy.request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path !== '/asset/fetch-local') return remote(method, path, body);
    return { ok: true, data: { recall_source: 'local', assets: local } };
  };
  const driver = createDriver({ profile: codex, ports });
  const post = (command, output, id, extra = {}) => driver.handle('PostToolUse', {
    ...at, tool_name: 'Bash', tool_input: { command }, tool_response: output, tool_use_id: id, ...extra,
  }, { onError: assert.fail });
  return { ...memory, post, calls };
}

async function missed(env = {}) {
  const memory = await opened([]);
  memory.ports.settings = settingsOf(env);
  await memory.post('npm test', failed, 'a');
  assert.deepEqual(await memory.post('npm test', failed, 'b'), {});
  return memory;
}

test('a remote lookup needs explicit consent, defers on a local miss and books only on delivery', async () => {
  for (const env of [{}, { EVOLVER_FAILURE_HUB: 'maybe' }, { EVOLVER_FAILURE_HUB: 'on', EVOLVER_RECALL: 'off' }]) {
    assert.deepEqual((await missed(env)).scheduled, []);
  }
  const { ports, scheduled, calls, post } = await missed({ EVOLVER_FAILURE_HUB: 'on' });
  assert.equal(scheduled.length, 1);
  assert.doesNotMatch(scheduled[0], /redis|assertion/i);
  assert.deepEqual(calls.map(call => call.path), ['/asset/fetch-local']);
  assert.ok(await runBackgroundTasks(ports, scheduled));
  assert.ok(calls.some(call => call.path === '/asset/fetch' && call.body.context.trigger === 'check_failed'));
  assert.deepEqual((await ports.sessions.read('s')).injected, {});
  assert.deepEqual(await post('git status', '', 'c', { turn_id: 'old' }), {});
  const responses = await Promise.all([post('git status', '', 'd'), post('git diff', '', 'e')]);
  assert.equal(responses.filter(r => r.hookSpecificOutput?.additionalContext?.includes('Fix flaky Redis')).length, 1);
  assert.equal((await ports.sessions.read('s')).injected[ASSET.asset_id].turn, 1);
});

test('an unavailable, degraded, withheld or below-threshold local response cannot trigger a network fallback', async () => {
  const local = { assets: [], recall_source: 'local' };
  for (const response of [
    { ok: false, status: 404 },
    { ok: true, data: { assets: [ASSET] } },
    { ok: true, data: { ...local, degraded: true } },
    { ok: true, data: { ...local, local_recall: { error: 'unavailable' } } },
    { ok: true, data: { ...local, trial_withheld: { asset_id: ASSET.asset_id, withheld_id: 'trial' } } },
    { ok: true, data: { ...local, assets: [{ ...ASSET, similarity: 0.29 }] } },
  ]) {
    const { ports, post, scheduled } = await opened();
    ports.settings.failureHub = true;
    const routes = [];
    ports.proxy.request = async (_, path) => { routes.push(path); return response; };
    await post('npm test', failed, 'a');
    assert.deepEqual(await post('npm test', failed, 'b'), {});
    assert.deepEqual(routes, ['/asset/fetch-local']);
    assert.deepEqual(scheduled, []);
  }
});

test('a local reply after a newer check or a reused session cannot join its ledger', async () => {
  for (const reuse of [false, true]) {
    const { ports, post } = await opened();
    const request = ports.proxy.request;
    ports.proxy.request = async (...args) => {
      if (reuse) await ports.sessions.update('s', state => ({ ...state, sessionEpoch: 2000 }));
      else await post('npm test', 'ℹ pass 1\nℹ fail 0', 'c');
      return request(...args);
    };
    await post('npm test', failed, 'a');
    assert.deepEqual(await post('npm test', failed, 'b'), {});
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
  }
});

test('a newer check or a disabled setting invalidates a deferred failure before lookup and before delivery', async () => {
  for (const delivered of [true, false]) for (const reset of ['check', 'settings', 'epoch']) {
    const { ports, scheduled, calls, post } = await missed({ EVOLVER_FAILURE_HUB: 'on' });
    if (delivered) assert.ok(await runBackgroundTasks(ports, scheduled));
    if (reset === 'check') assert.deepEqual(await post('npm test', 'ℹ pass 1\nℹ fail 0', 'c'), {});
    if (reset === 'settings') ports.settings = settingsOf({});
    if (reset === 'epoch') await ports.sessions.update('s', state => ({ ...state, sessionEpoch: 2000, waiting: null }));
    if (!delivered) {
      assert.ok(await runBackgroundTasks(ports, scheduled));
      assert.equal(calls.length, 1);
    }
    assert.deepEqual(await post('git status', '', 'd'), {});
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
  }
});

test('Codex recalls locally on the second distinct failure of the same check, in its own turn', async () => {
  const { post, ports, calls, scheduled } = await opened();
  await post('npm test', failed, 'a');
  await post('npm test', failed, 'a');
  await post('npm test api', failed, 'b');
  await post('npm test api', 'ℹ pass 1\nℹ fail 0', 'c');
  await post('npm test api', failed, 'd');
  await post('git status', '', 'e');
  await post('npm test api', failed, 'f', { turn_id: 'old' });
  assert.deepEqual(calls, []);
  const { hookSpecificOutput } = await post('npm test api', failed, 'g');
  assert.equal(hookSpecificOutput?.hookEventName, 'PostToolUse');
  assert.match(hookSpecificOutput.additionalContext, /Fix flaky Redis connection retries \(local\)/);
  assert.match(endedTurnSummaryOf({ strategies: [hookSpecificOutput.additionalContext], record: { checks: [] } }), /Fix flaky Redis/);
  assert.deepEqual(await post('npm test api', failed, 'h'), {});
  assert.deepEqual(calls.map(call => call.path), ['/asset/fetch-local']);
  const { body } = calls[0];
  assert.equal(body.context.trigger, 'check_failed');
  assert.equal(body.context.task, PROMPT);
  assert.equal(body.project_dir, at.cwd);
  assert.ok(body.timeout_ms > 500 && body.timeout_ms <= 3500);
  assert.equal((await ports.sessions.read('s')).injected[ASSET.asset_id].turn, 1);
  assert.deepEqual(scheduled, []);
});

test('the second slot survives changing timings, files, locations, counts and regressions until a new diagnostic shows progress', async () => {
  const { post, calls } = await opened([]);
  const report = (passed, failed, problem) => [passed + ' passed, ' + failed + ' failed', 'AssertionError: ' + problem].join('\n');
  const first = 'Worker loses the lease during renewal';
  const next = 'Queue retries exceed maximum delivery attempts';
  await post('npm test', report(2, 3, first), 'a');
  await post('npm test', report(2, 3, first), 'b');
  await post('npm test', report(3, 2, first + ' in /tmp/worker.js:10:30 after 5ms'), 'c');
  await post('npm test', report(1, 4, next), 'd');
  await post('npm test', report(3, 1, next), 'e');
  await post('npm test', report(3, 2, next) + '\nAssertionError: unrelated diagnostic', 'f');
  assert.equal(calls.length, 1);
  await post('npm test', report(3, 2, next), 'g');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].body.text.includes(next));
});

test('an inline Node assertion script separates attempts without certifying the script as a passed check', async () => {
  const { post, calls } = await opened([]);
  const probe = "@'\nimport assert from 'node:assert/strict';\nassert.equal(value, 1);\n'@ | node --input-type=module";
  await post('npm test', failed, 'a');
  await post(probe, 'OK', 'b');
  await post('npm test', failed, 'c');
  assert.equal(calls.length, 0);
  await post('npm test', failed, 'd');
  assert.equal(calls.length, 1);
});

test('bare diagnostic output from Go, tsc, Node and Vitest reaches the failure lookup without paths or credentials', async () => {
  for (const [command, output, diagnostic] of [
    ['go test ./...', '--- FAIL: TestRedisTTL (0.01s)', 'TestRedisTTL'],
    ['go test ./...', 'FAIL\tcache/retries\t0.021s', 'cache/retries'],
    ['npx tsc --noEmit', 'C:\\Private Space\\api\\cache.ts(1,4): error TS2304: Cannot find name redis.', 'TS2304'],
    ['pnpm exec tsc -b', '\x1b[31mcache.ts:1:4 - error TS2345: Wrong argument\x1b[0m', 'TS2345'],
    ['node --test', '✖ redis reconnect (1.1ms)\nℹ fail 1', 'redis reconnect'],
    ['node --test', 'not ok 2 - redis connection retries', 'redis connection retries'],
    ['npx vitest run', ' FAIL  /home/private/cache.test.ts > reconnect on close', 'reconnect on close'],
    ['npm test', 'Error: redis token=redact_this_value https://private.invalid/secret', 'redis'],
  ]) {
    const { post, calls } = await opened();
    await post(command, output, 'a');
    await post(command, output, 'b');
    assert.equal(calls.length, 1, command + ' ' + diagnostic);
    assert.ok(calls[0].body.text.includes(diagnostic), calls[0].body.text);
    assert.doesNotMatch(calls[0].body.text, /private|redact_this_value/i);
  }
});

test('passing, running and unknown checks and disabled recall do not start a lookup', async () => {
  for (const [output, recall] of [
    ['ok 1 - handles error TS1234: invalid input\n# pass 1\n# fail 0', true],
    ['not ok 1 - unavailable # TODO fix later', true],
    ['not ok 2 - expected diagnostic # todo later', true],
    ['Exit code: 0\nWall time: 0 seconds\nOutput:\nerror TS1234: expected diagnostic\nTests  1 passed (1)', true],
    ['Exit code: 0\nOutput:\n--- FAIL: example from a passing assertion\nok\tcache/pkg\t0.021s', true],
    ['Process running with session ID 4\nOutput:\n' + failed, true],
    ['Tests  1 passed (1)', true], ['no diagnostics', true], [failed, false],
  ]) {
    const { post, calls, ports } = await opened();
    ports.settings.recall = recall;
    await post('npm test', output, 'a');
    await post('npm test', output, 'b');
    assert.deepEqual(calls, []);
  }
});
