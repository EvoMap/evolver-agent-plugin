import assert from 'node:assert/strict';
import { test } from 'node:test';

import { distillDue } from '../../lib/app/distill-session.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { checkAtomicPoint, failureSignatureOf } from '../fixtures/core-atomic-point.mjs';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, fixTurn, modelAnswering, pointFor, screeningAnswer } from './work-turns.js';

const CORE_FIELDS = ['platform', 'session_id', 'trigger', 'ir_version', 'point', 'screen', 'record', 'user_prompt', 'final_answer', 'execution', 'project', 'persist', 'publish'];
const PLUGIN_FIELDS = ['project_dir', 'reused_asset_ids', 'distill_usage'];
const FAILURE_QUOTE = 'MaxRetriesPerRequestError: Reached the max retries per request limit';

test('a session that fixed a failing check sends points the Proxy\'s intake accepts, the portable one with a failure signature', async () => {
  const points = (prompt) => [
    { ...pointFor(prompt), scope: 'portable', bound_identifiers: [], trigger: 'Tests fail with MaxRetriesPerRequestError while Redis reconnects', evidence: [FAILURE_QUOTE] },
    pointFor(prompt),
  ];
  const made = memoryPorts({ distillAnswer: DRAFTED, project: { root: '/proj', head: 'f'.repeat(40), diff: '' }, model: modelAnswering(screeningAnswer(points)) });
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const [outcome] = await distillDue(made.ports);
  assert.deepEqual(outcome.results.map(({ status }) => status), ['drafted', 'drafted']);

  const bodies = made.requests.filter(({ path }) => path === '/conversation/distill').map(({ body }) => body);
  assert.equal(bodies.length, 2, 'one request per point');
  for (const body of bodies) {
    assert.deepEqual(Object.keys(body).filter((key) => !PLUGIN_FIELDS.includes(key)), CORE_FIELDS);
    assert.deepEqual([body.ir_version, body.publish, body.persist], ['atomic-point-v1', false, true]);
    const checked = checkAtomicPoint(body.point, body.screen, body.record);
    assert.equal(checked.ok, true, JSON.stringify(checked));
  }
  const [portable, bound] = bodies;
  assert.deepEqual([checkAtomicPoint(portable.point, portable.screen, portable.record).novelty_score, bound.screen], [1, null]);
  assert.deepEqual(failureSignatureOf(portable.record, portable.point.evidence), { check: 'test', codes: ['MaxRetriesPerRequestError'] });
  assert.deepEqual(portable.execution.trace.map(({ command }) => command), ['npm test', 'npm test'], 'both runs name the check a verifier can run again');
});
