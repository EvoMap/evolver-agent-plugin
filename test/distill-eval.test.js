import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { distillDue } from '../lib/app/distill-session.js';
import { sessionEnded } from '../lib/app/session-end.js';
import { memoryPorts } from './app/memory-ports.js';
import { changeTurn, fixTurn, modelAnswering } from './app/work-turns.js';

const SCRIPT = fileURLToPath(new URL('../scripts/distill-eval.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/eval-model.mjs', import.meta.url));
const model = (mode = '') => `"${process.execPath}" "${FIXTURE}" ${mode}`;

async function evaluator(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, ...args]);
  return JSON.parse(stdout);
}

async function evaluatorIn(cwd, ...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, ...args], { cwd });
  return JSON.parse(stdout);
}

const refused = (args, message) => assert.rejects(promisify(execFile)(process.execPath, [SCRIPT, ...args]), (error) => error.code === 1 && message.test(error.stderr), message.source);

async function workspace(t) {
  const made = memoryPorts({ model: modelAnswering({ methods: [], reason: 'not now' }) });
  for (const [sessionId, work] of [['fixed', fixTurn], ['small', changeTurn]]) {
    await work(made.ports, sessionId);
    await sessionEnded(made.ports, { sessionId, projectDir: '/proj' });
  }
  await distillDue(made.ports);
  const dir = mkdtempSync(join(tmpdir(), 'evolver-eval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const corpus = join(dir, 'corpus.json');
  const kept = await made.ports.corpus.read();
  kept[0].turns[0].prompt += ` API_TOKEN=${['sk-live-', 'Ab3dEf7Gh9Jk2Lm5Np8Qr1St'].join('')}`;
  writeFileSync(corpus, JSON.stringify(kept));
  return { dir, corpus };
}

test('the evaluator gates and labels the methods a prompt draws from a frozen corpus, and compares two prompts segment by segment', async (t) => {
  const { dir, corpus } = await workspace(t);
  const snapshot = join(dir, 'snapshot');
  assert.deepEqual([(await evaluator('freeze', corpus, snapshot)).entries], [2]);
  const [sharp, lean] = [join(dir, 'sharp'), join(dir, 'lean')];
  assert.deepEqual(await evaluator('extract', snapshot, sharp, '--model', model(), '--concurrency', '2'), { segments: 2, failed: 0 });

  await evaluator('label', sharp);
  const labels = join(sharp, 'labels.tsv');
  const [header, ...rows] = readFileSync(labels, 'utf8').trim().split('\n');
  assert.deepEqual(header.split('\t'), ['key', 'human_keep', 'title', 'signals', 'strategy', 'validation', 'check']);
  assert.deepEqual(rows.map((row) => row.split('\t')[0]).sort(), ['0:0', '1:0'], 'only methods the plugin would send are labeled');
  writeFileSync(labels, `${[header, ...rows.map((row) => {
    const cells = row.split('\t');
    cells[1] = cells[0] === '0:0' ? '1' : '0';
    return cells.join('\t');
  })].join('\n')}\n`);

  const { summary } = await evaluator('report', sharp);
  assert.deepEqual(
    [summary.segments, summary.methods, summary.gates, summary.checked, summary.not_in_record_steps, summary.sendable_per_session, summary.human],
    [{ answered: 2, failed: 0, producing: 2 }, 4, { sendable: 2, 'method.gene.signals': 2 }, 1, 0.333, 1, { labeled: 2, human_kept: 1 }],
    'a method out of shape stops at the plugin; a check counts only where the record ran it verbatim',
  );

  await evaluator('extract', snapshot, lean, '--model', model('lean'));
  const { paired } = await evaluator('report', sharp, lean);
  assert.deepEqual(paired, { segments: 2, sendable: [2, 0], difference: -2, interval95: [-2, -2], segments_better: { left: 2, right: 0 } });
});

test('the evaluator resumes a failed extraction and keeps a snapshot, a run, labels and comparisons from mixing', async (t) => {
  const { dir, corpus } = await workspace(t);
  const [snapshot, single] = [join(dir, 'snapshot'), join(dir, 'single')];
  await evaluator('freeze', corpus, snapshot);
  await refused(['freeze', corpus, snapshot], /already holds a frozen corpus/);
  writeFileSync(join(dir, 'one.json'), JSON.stringify(JSON.parse(readFileSync(corpus, 'utf8')).slice(0, 1)));
  await evaluator('freeze', join(dir, 'one.json'), single);

  const run = join(dir, 'run');
  assert.deepEqual(await evaluator('extract', snapshot, run, '--model', model('error')), { segments: 2, failed: 2 }, 'an error the model reports with exit 0 is a failed call, not an answer');
  const relativeModel = `"${process.execPath}" ./eval-model.mjs`;
  assert.deepEqual(await evaluatorIn(dirname(FIXTURE), 'extract', snapshot, run, '--model', relativeModel), { segments: 2, failed: 0 }, 'a model command named on the command line runs where the evaluator runs');
  assert.equal(readFileSync(join(run, 'extract.jsonl'), 'utf8').trim().split('\n').length, 4, 'a resumed run asks again only for the segments that failed');
  writeFileSync(join(dir, 'other.md'), 'another prompt');
  await refused(['extract', snapshot, run, '--prompt', join(dir, 'other.md')], /holds a run of another snapshot or prompt/);

  await evaluator('label', run);
  await refused(['label', run], /not overwritten/);

  const other = join(dir, 'other');
  await evaluator('extract', single, other, '--model', model('lean'));
  await refused(['report', run, other], /read different snapshots/);
  const failed = join(dir, 'failed');
  await evaluator('extract', snapshot, failed, '--model', model('error'));
  await refused(['report', run, failed], /share no segment both answered/);
  appendFileSync(join(single, 'corpus.json'), ' ');
  await refused(['extract', single, join(dir, 'late')], /no longer matches its manifest/);
});
