import assert from 'node:assert/strict';
import { test } from 'node:test';

import { distillDue } from '../../lib/app/distill-session.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { checkKeyMethod } from '../fixtures/core-key-method.mjs';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, fixTurn, methodFor, methodsAnswer, modelAnswering } from './work-turns.js';

const CORE_FIELDS = ['platform', 'session_id', 'trigger', 'ir_version', 'method', 'validation', 'record', 'user_prompt', 'final_answer', 'execution', 'project', 'persist', 'publish'];
const PLUGIN_FIELDS = ['project_dir', 'reused_asset_ids', 'distill_usage'];

test('a session that fixed a failing check sends methods the Proxy\'s intake accepts, keeping only the commands that ran', async () => {
  const methods = (prompt) => {
    const method = methodFor(prompt);
    const invented = { cmd: 'redis-cli CONFIG SET maxclients 100000', ref: 'R9' };
    return [
      { ...method, capsule: { ...method.capsule, commands: [invented, ...method.capsule.commands] } },
      { gene: { ...method.gene, title: 'A second method' }, capsule: { ...method.capsule, check: invented } },
    ];
  };
  const made = memoryPorts({ distillAnswer: DRAFTED, project: { root: '/proj', head: 'f'.repeat(40), diff: '' }, model: modelAnswering(methodsAnswer(methods)) });
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const [outcome] = await distillDue(made.ports);
  assert.deepEqual(outcome.results.map(({ status }) => status), ['drafted', 'drafted']);

  const bodies = made.requests.filter(({ path }) => path === '/conversation/distill').map(({ body }) => body);
  assert.equal(bodies.length, 2, 'one request per method');
  for (const body of bodies) {
    assert.deepEqual([body.ir_version, body.publish, body.persist], ['key-method-v1', false, true]);
    assert.deepEqual(Object.keys(body.method), ['gene', 'capsule']);
    const checked = checkKeyMethod(body.method, body.record);
    assert.equal(checked.ok, true, JSON.stringify(checked));
  }
  const [checked, unchecked] = bodies;
  assert.deepEqual(Object.keys(checked).filter((key) => !PLUGIN_FIELDS.includes(key)), CORE_FIELDS);
  assert.deepEqual(checked.method.capsule.commands.map(({ cmd }) => cmd), ['npm test 2>&1 | tail -5'], 'a command the record never ran is dropped');
  assert.deepEqual(checked.validation, ['npm test 2>&1 | tail -5'], 'the check that ran is declared for the Proxy to observe');
  assert.deepEqual([unchecked.method.capsule.check, 'validation' in unchecked], [null, false], 'a check the record never ran is no check');
  assert.deepEqual(checked.execution.trace.map(({ command }) => command), ['npm test', 'npm test'], 'both runs name the check a verifier can run again');
});
