import assert from 'node:assert/strict';
import { test } from 'node:test';

import { methodPromptOf } from '../lib/distill/method-prompt.js';
import { sessionRecordOf } from '../lib/distill/record.js';
import { methodBodyOf, reusedAssetIdsOf } from '../lib/distill/request.js';
import { workTurnOf } from '../lib/distill/work-turn.js';
import { turnRecordOf } from '../lib/turn/record.js';

const rangeOf = (records, source = 'observed') => ({
  turns: records.map((record, index) => workTurnOf({ turn: index + 1, prompt: 'Fix the client', record: { commands: [], edits: [], answer: 'Fixed.', ...record }, answer: 'Fixed.', now: 1 })),
  source,
});

const METHOD = { gene: { title: 'T' }, capsule: { check: null } };
const bodyOf = (range) => methodBodyOf({ platform: 'codex', sessionId: 's1', trigger: 'idle', session: sessionRecordOf(range), method: METHOD });

test('a check run with credentials on its command line goes in the trace and the record without them', () => {
  const checks = [
    { command: 'curl -u sentinel-user:CANARY_SECRET https://internal.example.test', exit: 0, failed: false },
    { command: 'npm test -- --token CANARY_TOKEN_1', exit: 0, failed: false },
    { command: "curl -u 'sentinel-user:CANARY_QUOTED' -H 'Authorization: Bearer CANARY_BEARER' https://internal.example.test", exit: 0, failed: false },
    { command: 'npm test -- --password "CANARY PASS"', exit: 0, failed: false },
    { command: "env PASSWORD='abc CANARY_SPACED' npm test", exit: 0, failed: false },
    { command: `curl -H 'Authorization: Digest username="u", response="CANARY_DIGEST"' -H 'Proxy-Authorization: Basic CANARYb' https://x.test`, exit: 0, failed: false },
  ];
  const body = bodyOf(rangeOf([{ checks }]));
  assert.doesNotMatch(JSON.stringify(body), /CANARY/);
  assert.deepEqual(body.execution.trace.map(({ command }) => command), ['curl -u [redacted] https://internal.example.test', 'npm test -- --token [redacted]',
    "curl -u [redacted] -H '[redacted]' https://internal.example.test", 'npm test -- --password [redacted]', 'env [redacted] npm test',
    "curl -H '[redacted]' -H '[redacted]' https://x.test"]);
});

test('a check of unknown result is a plain command in the record and supplies no trace row or made-up exit code', () => {
  const body = bodyOf(rangeOf([{ checks: [{ command: 'npm run lint', exit: null, failed: null }, { command: 'npm test', exit: null, failed: false }] }], 'reported'));
  assert.deepEqual(body.record.filter(({ kind }) => kind === 'command' || kind === 'check'), [{ kind: 'command', text: 'npm run lint' }, { kind: 'check', text: 'npm test' }]);
  assert.deepEqual(body.execution.trace, [{ command: 'npm test', ok: true, source: 'reported' }]);
  assert.match(methodPromptOf({ record: body.record }), /\nR4 check \(passed, no exit code\): npm test\n/);
});

test('a check cut to the length limit, now or in a range kept under older rules, supplies no trace row', () => {
  const longCheck = `cd /proj && python3 - <<'EOF'\np='src/a.js'\n${'s = s.replace("x", "y")\n'.repeat(60)}EOF\nnpm test`;
  const keptCut = { turn: 1, prompt: 'Fix the client', answer: 'Fixed.', at: 1,
    steps: [{ kind: 'check', command: longCheck.slice(0, 1000), exit: 0, failed: false }] };
  for (const range of [rangeOf([{ checks: [{ command: longCheck, exit: 0, failed: false }, { command: 'npm test', exit: 0, failed: false }] }]),
    { turns: [keptCut, ...rangeOf([{ checks: [{ command: 'npm test', exit: 0, failed: false }] }]).turns], source: 'observed' }]) {
    assert.deepEqual(bodyOf(range).execution.trace, [{ command: 'npm test', exit: 0, source: 'observed' }]);
  }
});


test('the record and the trace keep a passing check\'s output and name the check a verifier can run again', () => {
  const command = 'cd app; npm ci && npx vitest run src 2>&1 | tail -20';
  const body = bodyOf(rangeOf([{ checks: [{ command, exit: 0, failed: false, output: 'Tests 4 passed (4)' }] }]));
  assert.deepEqual(body.record.filter(({ kind }) => kind === 'check' || kind === 'output'), [{ kind: 'check', text: command, exit: 0 }, { kind: 'output', text: 'Tests 4 passed (4)' }]);
  assert.deepEqual(body.execution.trace, [{ command: 'cd app && npx vitest run src', exit: 0, source: 'observed' }]);
});

const settingsDiffOf = (content) => `diff --git a/settings.json b/settings.json\n${content.split('\n').map((line) => `+${line}`).join('\n')}\n`;
const withSnapshot = (diff) => ({ ...rangeOf([{ checks: [] }]), project: { root: '/project', head: 'abc123', diff } });

test('the Proxy body rechecks a saved snapshot with the current secret filter and leaves out one holding a credential, without changing what was saved', () => {
  for (const [name, content] of [
    ['a quoted JSON credential', '{"accessToken":"opaque-example-123456789"}'],
    ['a credential object', '{"token":{"value":"opaqueFixtureObject"}}'],
    ['a credential array', '{"refreshToken":["opaqueFixtureArray"]}'],
    ['a credential nested multiline value', JSON.stringify({ token: { values: [
      { value: 'opaqueFixtureNested', closing: '} ]', quoted: 'escaped "quote" and { [' },
      ['ordinary', { closing: '] }' }],
    ] } }, null, 2)],
  ]) {
    const range = withSnapshot(settingsDiffOf(content));
    const saved = range.project.diff;
    const body = bodyOf(range);
    assert.deepEqual(body.project, { diff_omitted: 'secret' }, name);
    assert.doesNotMatch(JSON.stringify(body), /opaque-example|opaqueFixture/, name);
    assert.equal(range.project.diff, saved, name);
  }
});

test('the Proxy body keeps a clean saved snapshot as it was saved: an empty diff, and business keys with scalar, object and array values', () => {
  for (const diff of ['', ...['orders.id', { columns: ['orders.id'], closing: '} ]' }, ['orders.id', { column: 'tenant.id' }]].map((primaryKey) => settingsDiffOf(JSON.stringify({ primaryKey })))]) {
    const range = withSnapshot(diff);
    assert.deepEqual(bodyOf(range).project, range.project, diff);
  }
});

const assetId = (digit) => `sha256:${String(digit).repeat(64)}`;
const injectedAt = (turn, at = turn) => ({ turn, injectedAt: at, strategyText: '' });

test('the reused assets of a range are those injected into its turns, valid ids only, in injection order, at most 20', () => {
  const range = { sessionEpoch: 7, turns: [{ turn: 2 }, { turn: 3, sessionEpoch: 7 }] };
  const injected = {
    [assetId(3)]: injectedAt(3, 30),
    [assetId(1)]: injectedAt(1),
    [assetId(2)]: injectedAt(2),
    [assetId(4)]: injectedAt(3, 20),
    'sha256:step1': injectedAt(2),
    [`sha256:${'A'.repeat(64)}`]: injectedAt(2),
    [assetId(5)]: { turn: '2', injectedAt: 1 },
  };
  assert.deepEqual(reusedAssetIdsOf({ injected, sessionEpoch: 7 }, range), [assetId(2), assetId(4), assetId(3)]);

  const many = Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`sha256:${index.toString(16).padStart(64, '0')}`, injectedAt(2, 100 - index)]));
  const kept = reusedAssetIdsOf({ injected: many, sessionEpoch: 7 }, range);
  assert.equal(kept.length, 20);
  assert.equal(kept[0], `sha256:${(24).toString(16).padStart(64, '0')}`, 'the earliest injections are kept');
});

test('a turn of another session epoch reused nothing this session file booked', () => {
  const injected = { [assetId(1)]: injectedAt(1) };
  assert.deepEqual(reusedAssetIdsOf({ injected, sessionEpoch: 9 }, { sessionEpoch: 7, turns: [{ turn: 1 }] }), []);
  assert.deepEqual(reusedAssetIdsOf({ injected, sessionEpoch: 9 }, { sessionEpoch: 7, turns: [{ turn: 1, sessionEpoch: 9 }] }), [assetId(1)]);
  assert.deepEqual(reusedAssetIdsOf({ injected }, { sessionEpoch: 7, turns: [{ turn: 1 }] }), [assetId(1)], 'a ledger from before epochs');
  assert.deepEqual(reusedAssetIdsOf({}, { turns: [{ turn: 1 }] }), []);
});

test('a body carries reused_asset_ids only when there are some', () => {
  const session = sessionRecordOf(rangeOf([{ checks: [{ command: 'npm test', exit: 0, failed: false }] }]));
  const body = (reusedAssetIds) => methodBodyOf({ platform: 'codex', sessionId: 's1', trigger: 'idle', session, method: METHOD, reusedAssetIds });
  assert.deepEqual(body([assetId(1)]).reused_asset_ids, [assetId(1)]);
  assert.equal('reused_asset_ids' in body([]), false);
  assert.equal('reused_asset_ids' in body(undefined), false);
});

test('the record opens with what the person asked before the range, as context the model is told not to quote', () => {
  const range = { ...rangeOf([{ edits: ['src/a.js'], checks: [] }]), lead: { task: 'Why is the statement page slow?', recent: [{ prompt: 'Look at the server logs', answer: 'The route takes 9s.' }] } };
  const { record } = sessionRecordOf(range);
  assert.deepEqual(record.slice(0, 6), [
    { kind: 'turn', text: 'Session request (context)' },
    { kind: 'prompt', text: 'Why is the statement page slow?' },
    { kind: 'turn', text: 'Earlier turn (context)' },
    { kind: 'prompt', text: 'Look at the server logs' },
    { kind: 'answer', text: 'The route takes 9s.' },
    { kind: 'turn', text: 'Turn 1' },
  ]);
  assert.match(methodPromptOf({ record }), /marked "\(context\)"[\s\S]*Never cite a context line in the Capsule\./);
});

test('a range with no lead keeps the record it had', () => {
  assert.deepEqual(sessionRecordOf(rangeOf([{ edits: ['src/a.js'], checks: [] }])).record[0], { kind: 'turn', text: 'Turn 1' });
});

test('a failed command keeps the end of its output in the record; a command that worked keeps none', () => {
  const record = turnRecordOf([
    { kind: 'shell', command: 'kubectl get pods', exit: 0, output: 'ok' },
    { kind: 'shell', command: 'kubectl logs web', exit: 1, output: 'Error from server (NotFound): pods "web" not found' },
  ]);
  const body = bodyOf({ turns: [workTurnOf({ turn: 1, prompt: 'p', record: { ...record, commands: [...record.commands, 'a', 'b'] }, answer: '', now: 1 })], source: 'observed' });
  assert.deepEqual(body.record.filter(({ kind }) => kind === 'command' || kind === 'output'), [
    { kind: 'command', text: 'kubectl get pods' },
    { kind: 'command', text: 'kubectl logs web', failed: true },
    { kind: 'output', text: 'Error from server (NotFound): pods "web" not found' },
  ]);
  assert.match(methodPromptOf({ record: body.record }), /R\d+ command \(failed\): kubectl logs web\n/);
});

test('the model writes a method in the language the person asked in, keeping errors, commands and tool names as they are', () => {
  assert.match(methodPromptOf({ record: [{ kind: 'prompt', text: '修一下 redis 重试' }] }), /LANGUAGE: write every Gene and Capsule field in the language the person wrote their requests in[\s\S]*Keep error messages, commands, code, file names and tool, library and API names verbatim/);
});

test('the model skips a problem only this repository\'s own rules create, and cites only a check that proves the method', () => {
  const prompt = methodPromptOf({ record: [] });
  assert.match(prompt, /3\. TRANSFERABLE: judge the KIND of problem, not where it happened\./);
  assert.match(prompt, /"check": the last command that actually ran and passed after the change AND exercises the code the method changed[\s\S]*otherwise the test run of the package or module holding the changed files\. Lint, formatting, type-checking, a build, or a check of other work is not this method's check; use null/);
});


test('a method body names the model the session ran on, and leaves the field out when none is known', () => {
  const session = sessionRecordOf(rangeOf([{ checks: [] }]));
  const body = (model) => methodBodyOf({ platform: 'codex', model, sessionId: 's1', trigger: 'idle', session, method: METHOD });
  assert.equal(body('claude-opus-5-5').model, 'claude-opus-5-5');
  assert.equal('model' in body(null), false);
});

test('the learning record retains the diagnostic before a long report or explicitly marks incomplete evidence', () => {
  const issue = 'TimeoutError: exhausted retries while updating the ledger';
  const omitted = '[check diagnostics omitted: output budget]';
  for (const exit of [0, 1]) {
    const summary = exit ? 'Tests 1 failed (1)' : 'Tests 1 passed (1)';
    const record = (messages) => {
      const output = [...messages, ...Array(24).fill('progress'), summary].join('\r\n');
      const body = bodyOf(rangeOf([turnRecordOf([{ kind: 'shell', command: 'npm test', exit, output }])]));
      return body.record.filter(row => row.kind === 'output').map(row => row.text);
    };
    for (const [messages, expected] of [
      [[issue, issue], issue],
      [[omitted, issue], omitted],
      [Array.from({ length: 22 }, (_, i) => issue + ' ' + i), omitted],
      [[issue + ' extra'.repeat(80)], omitted],
    ]) {
      const lines = record(messages);
      assert.equal(lines[0], expected);
      assert.equal(lines.at(-1), summary);
      assert.ok(lines.length <= 20);
    }
  }
});
