import assert from 'node:assert/strict';
import { test } from 'node:test';

import { methodTitleOf, methodsAnswerOf, sendableOf } from '../lib/distill/method.js';

const RECORD = [
  { kind: 'prompt', text: 'fix the flaky redis retries' },
  { kind: 'check', text: 'npm test -- --grep redis', exit: 1 },
  { kind: 'output', text: 'MaxRetriesPerRequestError: Reached the max ↵ retries per request limit' },
  { kind: 'check', text: 'make', exit: 0 },
  { kind: 'command', text: 'redis-cli ping' },
];
const RAN = { cmd: 'npm test -- --grep redis', ref: 'R2' };
const GENE = {
  title: 'Stop a Redis client from failing tests when its connection drops',
  signals: ['MaxRetriesPerRequestError in test output', 'Tests fail only under load', 'Connection resets during the suite'],
  summary: 'The client gives up after a fixed retry count per request, so a dropped connection fails the test.',
  strategy: ['Rerun the suite and read the first client error.', 'Compare the retry options with that error.', '(not in record) Lift the per-request retry limit and rerun.'],
  validation: 'Rerun the suite under load and confirm no retry error.',
  avoid: ['Raising the test timeout.'],
};
const CAPSULE = { case: 'The client dropped its connection under load.', commands: [RAN], check: RAN, refs: ['R2', 'R3'] };
const METHOD = { gene: GENE, capsule: CAPSULE };
const FULL_STEP = 's'.repeat(400);

test('a method the Proxy would refuse is named by its field; a command or check that never ran is dropped, not the method', () => {
  assert.equal(methodTitleOf({ gene: { title: RECORD[2].text }, capsule: { failures: [{ ref: 'R3', quote: RECORD[2].text }] } }), '');
  const rows = [
    ['a sound method', {}, {}, { method: METHOD }],
    ['one signal and a short summary', { signals: GENE.signals.slice(0, 1), summary: 'Retry more.' }, {}, { method: { gene: { ...GENE, signals: GENE.signals.slice(0, 1), summary: 'Retry more.' }, capsule: CAPSULE } }],
    ['no signal', { signals: [] }, {}, { field: 'method.gene.signals' }],
    ['an empty summary', { summary: ' ' }, {}, { field: 'method.gene.summary' }],
    ['two steps', { strategy: GENE.strategy.slice(0, 2) }, {}, { field: 'method.gene.strategy' }],
    ['condition clipped mid-sentence by recall', { preconditions: ['例'.repeat(100)], avoid: [] }, {}, { field: 'method.gene.strategy' }],
    ['no citation for a failure reason', { failure_reasons: ['The retry limit was unchanged.'] }, {}, { field: 'method.capsule.failures' }],
    ['noncanonical line number', { failure_reasons: ['The retry limit was unchanged.'] },
      { failures: [{ ref: 'R03', quote: RECORD[2].text }] }, { field: 'method.capsule.failures' }],
    ['a different failure at the cited line', { failure_reasons: ['The retry limit was unchanged.'] },
      { failures: [{ ref: 'R3', quote: 'Timeout' }] }, { field: 'method.capsule.failures' }],
    ['a private failure used as a public reason', { failure_reasons: [RECORD[2].text] },
      { failures: [{ ref: 'R3', quote: RECORD[2].text }] }, { field: 'method.gene' }],
    ['a private diagnostic embedded in a signal',
      { failure_reasons: ['The retry limit was unchanged.'], signals: [`Watch for ${RECORD[2].text.toLowerCase().replace('max ↵', 'ｍａｘ   ')} here`] },
      { failures: [{ ref: 'R3', quote: RECORD[2].text }] }, { field: 'method.gene' }],
    ['nine full steps, within what recall injects', { strategy: Array(9).fill(FULL_STEP), avoid: [] }, {}, { method: { gene: { ...GENE, strategy: Array(9).fill(FULL_STEP), avoid: [] }, capsule: CAPSULE } }],
    ['ten full steps, past what recall injects', { strategy: Array(10).fill(FULL_STEP) }, {}, { field: 'method.gene.strategy' }],
    ['a short case', {}, { case: 'Lifted the limit.' }, { method: { gene: GENE, capsule: { ...CAPSULE, case: 'Lifted the limit.' } } }],
    ['an empty case', {}, { case: '' }, { field: 'method.capsule.case' }],
    ['a command short as it ran', {}, { commands: [RAN, { cmd: 'make', ref: 'R4' }] }, { method: { gene: GENE, capsule: { ...CAPSULE, commands: [RAN, { cmd: 'make', ref: 'R4' }] } } }],
    ['a command citing no record line', {}, { commands: [{ cmd: 'make', ref: 'line 4' }, RAN] }, { method: METHOD }],
    ['a ref that is no record line', {}, { refs: ['R2', 'the output'] }, { field: 'method.capsule.refs' }],
    ['a command no record line holds', {}, { commands: [{ cmd: 'redis-cli FLUSHALL --async', ref: 'R9' }, RAN] }, { method: METHOD }],
    ['a command spliced across two lines', {}, { commands: [{ cmd: 'flaky redis retries npm test', ref: 'R1' }, RAN] }, { method: METHOD }],
    ['a check that never ran', {}, { check: { cmd: 'npm run test:redis', ref: 'R4' } }, { method: { gene: GENE, capsule: { ...CAPSULE, check: null } } }],
    ['a command found only inside a longer word or command', {}, { commands: [{ cmd: 'ma', ref: 'R4' }, { cmd: 'npm test -- --grep red', ref: 'R2' }, RAN] }, { method: METHOD }],
    ['a command retyped with other spacing, quotes and a line break', {}, { commands: [{ cmd: '`npm  test -- --grep redis`', ref: 'R2' }, { cmd: 'make', ref: 'R4' }] }, { method: { gene: GENE, capsule: { ...CAPSULE, commands: [{ cmd: '`npm  test -- --grep redis`', ref: 'R2' }, { cmd: 'make', ref: 'R4' }] } } }],
    ['a command only a prompt or output holds', {}, { commands: [{ cmd: 'fix the flaky redis retries', ref: 'R1' }, { cmd: 'the max retries', ref: 'R3' }, RAN] }, { method: METHOD }],
    ['a check only a command line holds', {}, { commands: [], check: { cmd: 'redis-cli ping', ref: 'R5' } }, { method: { gene: GENE, capsule: { ...CAPSULE, commands: [] , check: null } } }],
    ['a command or ref citing a line past the record', {}, { commands: [{ cmd: 'make', ref: 'R9' }, RAN], refs: ['R2', 'R9', 'R0'] }, { method: { gene: GENE, capsule: { ...CAPSULE, refs: ['R2'] } } }],
  ];
  for (const [name, gene, capsule, expected] of rows) {
    const sendable = sendableOf({ gene: { ...GENE, ...gene }, capsule: { ...CAPSULE, ...capsule } }, RECORD);
    if (expected.field) assert.deepEqual(sendable, { status: 'rejected', reason: 'ir_invalid', field: expected.field }, name);
    else assert.deepEqual(sendable, { status: 'sendable', method: expected.method }, name);
  }
});

const LONG_TITLE = `Stop a Redis client ${'from failing tests when its connection drops '.repeat(3)}`.trim();

test('an answer is kept as written, only normalized, and what it leaves unsaid or recall could never inject is named for the rewrite', () => {
  const methodIn = (gene = {}, capsule = {}, extra = []) => JSON.stringify({ methods: [{ gene: { ...GENE, ...gene }, capsule: { ...CAPSULE, ...capsule } }, ...extra] });
  const longStep = `(not in record) ${'open the authenticated client and read its network panel '.repeat(10)}`;
  const rows = [
    ['a sound method is left as it is', methodIn(), { method: METHOD }],
    ['a long title, a long step, seven steps and five avoids stay whole', methodIn({ title: LONG_TITLE, strategy: [...GENE.strategy, longStep, 'E.', 'F.', 'G.'], avoid: Array(5).fill('No.') }), { title: LONG_TITLE, strategy: [...GENE.strategy, longStep, 'E.', 'F.', 'G.'], avoid: Array(5).fill('No.') }],
    ['a lone step, signal and avoid become lists', methodIn({ signals: 'Connection resets', avoid: 'No.' }), { signals: ['Connection resets'], avoid: ['No.'] }],
    ['the optional parts get their empty default', methodIn({ avoid: undefined }, { commands: undefined, check: undefined, refs: undefined }), { avoid: [], commands: [], check: null, refs: [] }],
    ['a third method stays', methodIn({}, {}, [METHOD, METHOD]), { count: 3 }],
    ['text that is no JSON', 'Nothing worth sharing here.', { problem: 'it holds no JSON object' }],
    ['JSON with no methods list', '{"insights": []}', { problem: 'its JSON object has no "methods" list' }],
    ['a method with no strategy or case', methodIn({ strategy: [] }, { case: '' }), { problem: 'methods[0] has no "gene.strategy", "capsule.case"' }],
    ['a strategy recall could never inject', methodIn({ strategy: Array(10).fill(FULL_STEP) }), { problem: 'methods[0] has a strategy, avoid and validation over 4000 characters together, so recall could never inject it; write fewer, shorter steps' }],
    ['a method with no capsule', JSON.stringify({ methods: [{ gene: GENE }] }), { problem: 'methods[0] has no "capsule"' }],
  ];
  for (const [name, reply, expected] of rows) {
    const { methods, problem } = methodsAnswerOf(reply);
    if (expected.problem) { assert.equal(problem, expected.problem, name); continue; }
    assert.equal(problem, undefined, name);
    if (expected.count) { assert.equal(methods.length, expected.count, name); continue; }
    const [method] = methods;
    if (expected.method) { assert.deepEqual(method, expected.method, name); continue; }
    const fields = { ...method.gene, ...method.capsule };
    for (const [field, wanted] of Object.entries(expected)) {
      if (typeof wanted === 'function') assert.ok(wanted(fields[field]), `${name}: ${JSON.stringify(fields[field])}`);
      else assert.deepEqual(fields[field], wanted, name);
    }
  }
});
