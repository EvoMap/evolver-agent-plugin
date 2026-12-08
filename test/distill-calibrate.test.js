import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { distillDue } from '../lib/app/distill-session.js';
import { sessionEnded } from '../lib/app/session-end.js';
import { memoryPorts } from './app/memory-ports.js';
import { POINT_TITLE, changeTurn, fixTurn, modelAnswering } from './app/work-turns.js';
import { fakeProxy } from './helpers/fake-proxy.js';

const SCRIPT = fileURLToPath(new URL('../scripts/distill-calibrate.mjs', import.meta.url));
const MODEL = fileURLToPath(new URL('./fixtures/calibrate-model.mjs', import.meta.url));

async function corpusOf(sessions) {
  const made = memoryPorts({ model: modelAnswering({ insights: [], reason: 'not now' }) });
  for (const [sessionId, work] of sessions) {
    await work(made.ports, sessionId);
    await sessionEnded(made.ports, { sessionId, projectDir: '/proj' });
  }
  await distillDue(made.ports);
  return made.ports.corpus.read();
}

test('the calibration runner gates the corpus the plugin kept, asks the model, screens and has the Proxy judge each point without keeping it, and reports', async (t) => {
  const refused = { ok: true, status: 'draft', quality: { ok: false, reason: 'too_project_specific', terms: ['invoiceTotal'] } };
  const proxy = await fakeProxy({ distillAnswer: refused });
  const dir = mkdtempSync(join(tmpdir(), 'evolver-calibrate-'));
  t.after(() => {
    proxy.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const corpus = join(dir, 'corpus.json');
  const token = ['sk-live-', 'Ab3dEf7Gh9Jk2Lm5Np8Qr1St'].join('');
  const kept = await corpusOf([['fixed', fixTurn], ['small', changeTurn]]);
  kept[0].turns[0].prompt += ` API_TOKEN=${token}`;
  writeFileSync(corpus, JSON.stringify(kept));
  const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, corpus, '--model', `"${process.execPath}" "${MODEL}" API_TOKEN=${token}`], { env: proxy.env });
  assert.ok(!stdout.includes(token), 'the report does not repeat a credential written into the model command');
  const report = JSON.parse(stdout);
  assert.deepEqual([report.prompt_version, report.entries, report.gate], ['atomic-point-v1', 2, { passed: 1, pass_rate: 0.5, below: { too_little_work: 1 } }]);
  assert.deepEqual([report.model_answers, report.points, report.scopes, report.outcomes, report.rejection_reasons], [{ answered: 1 }, 2, { portable: 1, project_bound: 1 }, { rejected: 2 }, { too_project_specific: 2 }]);
  assert.deepEqual(report.per_point, [
    { session_id: 'testagent:fixed', title: 'ioredis: A dropped Redis connection fails the tests', scope: 'portable', status: 'rejected', by: 'proxy', reason: 'too_project_specific', terms: ['invoiceTotal'], covered: 0 },
    { session_id: 'testagent:fixed', title: POINT_TITLE, scope: 'project_bound', status: 'rejected', by: 'proxy', reason: 'too_project_specific', terms: ['invoiceTotal'] },
  ]);
  const [{ body }, second] = proxy.requests.filter((request) => request.path === '/conversation/distill');
  assert.deepEqual([body.persist, body.publish, body.ir_version, body.session_id, body.screen.samples.length, second.body.screen], [false, false, 'atomic-point-v1', 'testagent:fixed', 3, null]);
  assert.ok(!JSON.stringify(body).includes(token), 'a turn kept before a redaction rule existed is redacted again as it is replayed');
});

test('the calibration runner refuses a limit that is not a count of entries before it reads the corpus', async () => {
  for (const limit of ['0', '-1', '1.5', 'all']) {
    const run = promisify(execFile)(process.execPath, [SCRIPT, 'missing-corpus.json', `--limit=${limit}`]);
    await assert.rejects(run, (error) => error.code === 1 && error.stderr.includes(`--limit takes a whole number of entries, 1 or more, not ${limit}`), limit);
  }
});
