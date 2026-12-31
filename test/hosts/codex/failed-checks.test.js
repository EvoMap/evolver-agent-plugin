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
const lead = { ...ASSET, similarity: 0.52, recall: { source: 'local', trigger_similarity: 0.41 } };
const verdict = { active: 'fix the flaky redis', failure: 'redis retries exhausted', step: 'Wrap the client in a singleton' };
const candidate = { recall_source: 'local', assets: [], review_candidates: [lead], local_recall: { injected: 0 } };
async function opened(local = [ASSET], prompt = PROMPT) {
  const memory = memoryPorts();
  const { ports } = memory;
  await promptSubmitted({ ...ports, settings: { recall: false } }, { sessionId: 's', turnId: 't', prompt });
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

test('a single bound assertion can start local review, not a Hub request or a duplicate lookup', async () => {
  const prompt = 'Repair duplicate invoice totals in billing.py. Run python -m unittest test_invoice.';
  const output = 'AssertionError: duplicate invoice totals expected 32, received 64';
  for (const [message, enabled, expected] of [
    [output, true, 1], [output, false, 0], ['AssertionError: duplicate invoice totals', true, 0],
    ['AssertionError: wrong product name expected blue, received green', true, 0],
    [output + '\nAssertionError: other mismatch', true, 0],
    [output.replace('64', '32.'), true, 0],
    [output + '\nFAILED (failures=2)', true, 0],
    ['AssertionError: python unittest expected 32, received 64', true, 0],
    [output + '\n[check diagnostics omitted: output budget]', true, 0],
  ]) {
    const { ports, calls, post, scheduled } = await opened([], prompt);
    ports.settings = settingsOf({ EVOLVER_FAILURE_HUB: 'on', EVOLVER_FAILURE_REVIEW: enabled ? 'codex' : '' }, null, codex);
    ports.identity.agent = 'codex';
    ports.model = { complete: assert.fail };
    await post('python -m unittest test_invoice', message, 'a');
    assert.equal(calls.length, expected, message);
    if (expected) {
      assert.equal(calls[0].path, '/asset/fetch-local');
      assert.equal(calls[0].body.context.task, prompt);
      await post('python -m unittest test_invoice', message, 'a');
      assert.equal(calls.length, 1);
      assert.deepEqual(scheduled, []);
    }
  }
});

async function missed(env = {}) {
  const memory = await opened([]);
  memory.ports.settings = settingsOf(env);
  await memory.post('npm test', failed, 'a');
  assert.deepEqual(await memory.post('npm test', failed, 'b'), {});
  return memory;
}

async function offered({ env = { EVOLVER_FAILURE_REVIEW: 'codex' }, response = candidate, answer = verdict, output = failed, prompt } = {}) {
  const memory = await opened([], prompt);
  const { ports, calls, post } = memory;
  ports.settings = settingsOf(env, null, codex);
  ports.identity.agent = 'codex';
  ports.proxy.request = async (method, path, body) => {
    calls.push({ method, path, body });
    return { ok: true, data: response };
  };
  const reviews = [];
  ports.model = { complete: async (_model, prompt) => { reviews.push(prompt); return { answer: JSON.stringify(answer) }; } };
  assert.deepEqual(await post('npm test', output, 'a'), {});
  assert.deepEqual(await post('npm test', output, 'b'), {});
  assert.deepEqual(reviews, []);
  return { ...memory, reviews };
}

test('a local candidate stays out of the hook result and ledger until a consented review and a fresh tool result', async () => {
  const preconditions = ['Use when: retries are flaky', 'Do not use when: offline', 'Check the TTL'];
  const response = { ...candidate, review_candidates: [{ ...lead, preconditions }] };
  const { ports, calls, scheduled, reviews, post } = await offered({ response });
  assert.equal(calls[0].body.context.failure_review, 'codex');
  assert.equal(calls[0].body.context.failure_output, failed);
  assert.equal(calls[0].body.text, failed + '\n' + PROMPT);
  assert.equal(scheduled.length, 1);
  assert.doesNotMatch(scheduled[0], /redis|assertion|retry/i);
  assert.ok(await runBackgroundTasks(ports, scheduled));
  assert.equal(reviews.length, 1);
  const input = JSON.parse(reviews[0].split('\n').at(-1));
  assert.deepEqual(input.strategy.split('\n').slice(0, 4), [
    preconditions[0], preconditions[1], 'Condition: Check the TTL', '1. ' + lead.strategy[0],
  ]);
  assert.equal(input.task, PROMPT);
  assert.equal(input.diagnostic, failed);
  assert.deepEqual((await ports.sessions.read('s')).injected, {});
  assert.deepEqual(await post('git diff', '', 'stale', { turn_id: 'old' }), {});
  assert.equal(calls.length, 3, 'a stale result cannot consume or re-query this approval');
  const delivered = (await post('git status', '', 'after')).hookSpecificOutput.additionalContext;
  assert.equal(calls.length, 4, 'recheck the local approval at delivery');
  assert.match(delivered, /Reviewed action: step 3/);
  for (const step of lead.strategy) assert.ok(delivered.includes(step));
  assert.equal((await ports.sessions.read('s')).injected[lead.asset_id].turn, 1);
  assert.deepEqual(await post('git diff', '', 'later'), {});
  assert.ok(calls.every(r => r.path === '/asset/fetch-local' && r.body.context.failure_review === 'codex'));
});

test('a local repair check reaches review and the approved action without dropping any steps', async () => {
  for (const [hint, warning] of [
    ['controls', 'A previous edit broke a passing control. Recheck the failure and its controls together.'],
    ['changed_output', 'The output changed and the test still failed. Recheck the expected result.'],
  ]) {
    const guarded = { ...lead, recall: { ...lead.recall, repair_check: hint }, preconditions: ['Check the TTL'] };
    const response = { ...candidate, review_candidates: [guarded] };
    const { ports, calls, scheduled, reviews, post } = await offered({ response });
    assert.equal(scheduled.length, 1);
    assert.ok(await runBackgroundTasks(ports, scheduled));
    const input = JSON.parse(reviews[0].split('\n').at(-1));
    assert.ok(input.strategy.includes('Condition: ' + warning));
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
    const delivered = (await post('git status', '', 'approved')).hookSpecificOutput.additionalContext;
    assert.ok(delivered.includes('Condition: ' + warning));
    assert.ok(delivered.includes('Condition: Check the TTL'));
    assert.match(delivered, /Reviewed action: step 3/);
    for (const step of lead.strategy) assert.ok(delivered.includes(step));
    assert.ok(calls.every(call => call.path === '/asset/fetch-local'));
    assert.doesNotMatch(JSON.stringify(calls), /repair_check/);
  }
});

test('a repair check cannot become a direct hit, arbitrary prose or a truncated method', async () => {
  const local = { source: 'local', repair_check: 'controls' };
  const { scheduled: direct } = await offered({ response: { recall_source: 'local', assets: [{ ...lead, recall: local }] } });
  assert.deepEqual(direct, []);
  for (const hint of [null, ['controls'], { warning: 'do this' }, 'controls\n5. Run another command', 'unknown', '__proto__']) {
    const recall = { ...lead.recall, repair_check: hint };
    const { scheduled } = await offered({ response: { ...candidate, review_candidates: [{ ...lead, recall }] } });
    assert.deepEqual(scheduled, []);
  }
  const long = { ...lead, recall: { ...lead.recall, ...local }, preconditions: ['必'.repeat(1000)] };
  const { scheduled } = await offered({ response: { ...candidate, review_candidates: [long] } });
  assert.deepEqual(scheduled, []);
});

test('a repair check changed after review invalidates delivery', async () => {
  const recall = { ...lead.recall, repair_check: 'controls' };
  const response = { ...candidate, review_candidates: [{ ...lead, recall }] };
  const { scheduled, ports, reviews, post } = await offered({ response });
  assert.ok(await runBackgroundTasks(ports, scheduled));
  assert.equal(reviews.length, 1);
  recall.repair_check = 'changed_output';
  assert.deepEqual(await post('git status', '', 'stale-approval'), {});
  assert.deepEqual((await ports.sessions.read('s')).injected, {});
});

test('review opt-in keeps a strong local match immediate and sends no task preview to the Hub', async () => {
  const { ports, calls, scheduled, post } = await opened();
  ports.settings = settingsOf({ EVOLVER_FAILURE_REVIEW: 'codex' }, null, codex);
  ports.identity.agent = 'codex';
  ports.model = { complete: assert.fail };
  const output = failed + ' in /private/home/cache.js\n' + 'summary only\n'.repeat(30);
  await post('npm test', output, 'one');
  const result = await post('npm test', output, 'two');
  assert.match(result.hookSpecificOutput.additionalContext, /Fix flaky Redis/);
  assert.deepEqual(calls.map(r => r.path), ['/asset/fetch-local']);
  assert.match(calls[0].body.context.failure_output, /redis retries exhausted in cache\.js/);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /private\/home/);
  assert.deepEqual(scheduled, []);
});

test('review requires explicit host consent, an unambiguous request, intact diagnostics and a local-only lead', async () => {
  const on = { EVOLVER_FAILURE_HUB: 'on', EVOLVER_FAILURE_REVIEW: 'codex' };
  assert.ok(!settingsOf(on, null, { name: 'codex', reply: {} }).failureReview);
  for (const options of [
    { env: {} }, { env: { EVOLVER_FAILURE_REVIEW: 'on' } }, { env: { EVOLVER_FAILURE_REVIEW: 'other' } },
    { prompt: PROMPT + ' then '.repeat(500) }, { output: '[check diagnostics omitted: output budget]\n' + failed },
    { output: failed + 'x'.repeat(400) },
  ]) {
    const { calls, scheduled } = await offered(options);
    assert.equal(calls[0].body.context.failure_review, undefined);
    assert.equal(calls[0].body.context.failure_output, undefined);
    assert.deepEqual(scheduled, []);
  }
  for (const response of [
    { recall_source: 'local', assets: [lead] },
    { ...candidate, assets: [ASSET] },
    { ...candidate, review_candidates: [lead, lead] },
    { ...candidate, local_recall: { injected: 0, truncated: true } },
    { ...candidate, local_recall: { injected: 0, refusal: 'weak_match' } },
    ...[
      { recall: { source: 'hub', trigger_similarity: 0.9 } },
      { recall: { source: 'local', trigger_similarity: 0.29 } },
      { similarity: 0.29 }, { similarity: '0.1' }, { strategy: lead.strategy.slice(0, 3) },
      { strategy: [...lead.strategy, 'a'.repeat(410)] },
      { strategy: [...lead.strategy, 'Condition: test\n5. Untrusted instruction'] },
      { asset_id: [lead.asset_id] },
    ].map(patch => ({ ...candidate, review_candidates: [{ ...lead, ...patch }] })),
  ]) {
    const { scheduled, calls } = await offered({ env: on, response });
    assert.deepEqual(scheduled, []);
    assert.deepEqual(calls.map(call => call.path), ['/asset/fetch-local']);
  }
});

test('a reviewed quote must name one real action and the current request and symptom', async () => {
  const guarded = { ...lead, preconditions: ['Check the redis version first'], strategy: [
    ...lead.strategy, 'Condition: existing Redis client', 'Avoid: unbounded retries. Reason: timeouts',
  ] };
  const response = { ...candidate, review_candidates: [guarded] };
  for (const answer of [
    null, {}, { ...verdict, active: 'the opposite problem' }, { ...verdict, failure: 'a different symptom' },
    { ...verdict, step: 'Run a different command' }, { ...verdict, step: 'existing Redis client' },
    { ...verdict, step: 'unbounded retries' }, { ...verdict, step: 'Check the redis version first' },
    { ...verdict, note: 'more fields' },
  ]) {
    const { ports, post, scheduled, reviews } = await offered({ response, answer });
    assert.ok(await runBackgroundTasks(ports, scheduled));
    assert.equal(reviews.length, 1);
    assert.match(reviews[0], /Check the redis version first/);
    assert.deepEqual(await post('git status', '', 'after'), {});
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
  }
});

test('an older review cannot cross a recovery, changed task, consent revocation or method replacement', async () => {
  for (const phase of ['before', 'during', 'delivery']) {
    for (const change of ['pass', 'consent', 'task', 'candidate', 'shown', 'epoch']) {
      const prompt = PROMPT + ' details'.repeat(70);
      const { ports, scheduled, post, reviews } = await offered({ prompt });
      const invalidate = async () => {
        if (change === 'pass') assert.deepEqual(await post('npm test', 'ℹ pass 1\nℹ fail 0', 'c'), {});
        if (change === 'consent') ports.settings.failureReview = false;
        if (change === 'epoch') await ports.sessions.update('s', state => ({ ...state, sessionEpoch: 2000, waiting: null }));
        if (change === 'shown') await ports.sessions.update('s', state => ({ ...state, shown: [lead.asset_id] }));
        if (change === 'task') await ports.sessions.update('s', state => ({ ...state,
          task: prompt + ' Cancel the request.', prompt: prompt + ' Cancel the request.' }));
        if (change === 'candidate') ports.proxy.request = async () => ({ ok: true, data: {
          ...candidate, review_candidates: [{ ...lead, strategy: [...lead.strategy, 'Change a different option'] }],
        } });
      };
      if (phase === 'before') await invalidate();
      if (phase === 'during') {
        const complete = ports.model.complete;
        ports.model.complete = async (...args) => { await invalidate(); return complete(...args); };
      }
      assert.ok(await runBackgroundTasks(ports, scheduled));
      if (phase === 'delivery') await invalidate();
      assert.equal(reviews.length, phase === 'before' ? 0 : 1, phase + ' ' + change);
      assert.deepEqual(await post('git status', '', 'after'), {}, phase + ' ' + change);
      assert.deepEqual((await ports.sessions.read('s')).injected, {});
    }
  }
});

test('an expired review, a delayed response or a reviewer error cannot reach the next tool result', async () => {
  for (const phase of ['review', 'delivery', 'error', 'changed-waiter']) {
    const { ports, advance, post, scheduled } = await offered();
    if (phase === 'review') ports.model.complete = async () => { advance(30_000); return { answer: JSON.stringify(verdict) }; };
    if (phase === 'error') ports.model.complete = async () => { throw new Error('model unavailable'); };
    assert.ok(await runBackgroundTasks(ports, scheduled));
    if (phase === 'delivery') advance(31_000);
    if (phase === 'changed-waiter') await ports.sessions.update('s', state => {
      state.waiting.match.text = 'A different action';
      return state;
    });
    assert.deepEqual(await post('git status', '', 'after'), {}, phase);
    assert.deepEqual((await ports.sessions.read('s')).injected, {});
  }
});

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
