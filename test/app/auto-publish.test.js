import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { distillDue } from '../../lib/app/distill-session.js';
import { promptSubmitted } from '../../lib/app/prompt.js';
import { sessionEnded } from '../../lib/app/session-end.js';
import { settingsOf } from '../../lib/runtime/settings.js';
import { memoryPorts } from './memory-ports.js';
import { DRAFTED, fixTurn, modelAnswering } from './work-turns.js';

const PROJECT = { root: '/proj', head: 'abc', diff: 'diff --git a/lib/redis.js b/lib/redis.js\n' };
const submits = (requests) => requests.filter(({ path }) => path.startsWith('/asset/submit'));

async function distilledWith(settings) {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = settings;
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  return { made, outcomes: await distillDue(made.ports) };
}

test('auto-publish is off unless the person turns it on, by setting or environment', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-settings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  assert.equal(settingsOf({}, file).autoPublish, false);
  writeFileSync(file, JSON.stringify({ autoPublish: true }));
  assert.equal(settingsOf({}, file).autoPublish, true);
  assert.equal(settingsOf({ EVOLVER_AUTO_PUBLISH: 'off' }, file).autoPublish, false);
  assert.equal(settingsOf({ EVOLVER_AUTO_PUBLISH: 'on' }).autoPublish, true);
  writeFileSync(file, '{"autoPublish": "yes"}');
  assert.equal(settingsOf({}, file).autoPublish, false, 'an invalid file pauses publishing with everything else');
});

test('without auto-publish a background draft waits for the person, as before', async () => {
  const { made } = await distilledWith({ autoDistill: true, autoPublish: false });
  assert.equal((await made.ports.drafts.read()).length, 1);
  assert.deepEqual(submits(made.requests), []);
});

test('with auto-publish a background draft goes to the Hub as a candidate for review, leaves the list and is logged', async () => {
  const { made } = await distilledWith({ autoDistill: true, autoPublish: true });
  const [submit] = submits(made.requests);
  assert.equal(submit.path, '/asset/submit-candidate', 'a draft without a receipt is a candidate the Hub reviews');
  assert.match(submit.body.request_id, /^evolver-agent-plugin\.draft\./);
  assert.deepEqual(await made.ports.drafts.read(), []);
  const logged = (await made.ports.outcomes.read()).filter(({ by }) => by === 'auto_publish');
  assert.deepEqual(logged.map(({ status, session }) => [status, session]), [['published', 'testagent:s1']]);
});

test('a draft the person corrected before publishing is never auto-published', async () => {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = { autoDistill: true, autoPublish: true };
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const originalUpdate = made.ports.drafts.update;
  made.ports.drafts.update = async (mutate) => {
    made.ports.drafts.update = originalUpdate;
    const result = await originalUpdate(mutate);
    // The person's correction lands right after the draft was written.
    await promptSubmitted(made.ports, { sessionId: 's1', prompt: 'still failing', waitMs: 0 });
    return result;
  };
  await distillDue(made.ports);
  assert.deepEqual(submits(made.requests), []);
});

test('a Hub that refuses keeps the draft for the person and logs why', async () => {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = { autoDistill: true, autoPublish: true };
  const request = made.ports.proxy.request;
  made.ports.proxy.request = async (method, path, body) => (path.startsWith('/asset/submit') ? { ok: false, error: 'hub 503' } : request(method, path, body));
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  await distillDue(made.ports);
  assert.equal((await made.ports.drafts.read()).length, 1);
  const [logged] = (await made.ports.outcomes.read()).filter(({ by }) => by === 'auto_publish');
  assert.deepEqual([logged.status, /hub 503/.test(logged.error)], ['publish_failed', true]);
});

test('a draft replaced under the same source after it was confirmed is not sent in its place', async () => {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = { autoDistill: true, autoPublish: true };
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const read = made.ports.drafts.read;
  let reads = 0;
  made.ports.drafts.read = async () => {
    const list = await read();
    reads += 1;
    return reads > 1 ? list.map((draft) => ({ ...draft, id: 'replaced' })) : list;
  };
  await distillDue(made.ports);
  assert.deepEqual(submits(made.requests), []);
  const [logged] = (await made.ports.outcomes.read()).filter(({ by }) => by === 'auto_publish');
  assert.equal(logged.status, 'publish_skipped');
  assert.match(logged.error, /no longer saved/);
});

test('a draft a newer distillation is rewriting is left to that run, and the log says so', async () => {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = { autoDistill: true, autoPublish: true };
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const read = made.ports.drafts.read;
  let reads = 0;
  made.ports.drafts.read = async () => {
    const list = await read();
    reads += 1;
    return reads > 1 ? list.map((draft) => ({ ...draft, pendingCandidateCheck: true })) : list;
  };
  await distillDue(made.ports);
  assert.deepEqual(submits(made.requests), []);
  const [logged] = (await made.ports.outcomes.read()).filter(({ by }) => by === 'auto_publish');
  assert.equal(logged.status, 'publish_skipped');
  assert.match(logged.error, /newer distillation/);
});

test('a log that cannot be written never stops the publication or the drafts after it', async () => {
  const made = memoryPorts({ distillAnswer: DRAFTED, project: PROJECT, model: modelAnswering() });
  made.ports.settings = { autoDistill: true, autoPublish: true };
  await fixTurn(made.ports, 's1');
  await sessionEnded(made.ports, { sessionId: 's1', projectDir: '/proj' });
  const update = made.ports.outcomes.update;
  made.ports.outcomes.update = async (mutate) => {
    const before = JSON.stringify(await made.ports.outcomes.read());
    const result = await update(mutate);
    if (JSON.stringify(await made.ports.outcomes.read()).includes('auto_publish') && !before.includes('auto_publish')) throw new Error('disk full');
    return result;
  };
  await distillDue(made.ports);
  assert.equal(submits(made.requests).length, 1);
});
