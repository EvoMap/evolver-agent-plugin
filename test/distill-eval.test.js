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
const PROMPT = fileURLToPath(new URL('../scripts/distill-eval/atomic-v3.md', import.meta.url));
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
  const made = memoryPorts({ model: modelAnswering({ skip: 'not now' }) });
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

async function judgedRun(snapshot, run, mode) {
  await evaluator('extract', snapshot, run, '--prompt', PROMPT, '--model', model(mode), '--concurrency', '2');
  return evaluator('judge', run, '--baseline-model', model(), '--judge-model', model());
}

test('the evaluator gates, judges and labels the points a prompt draws from a frozen corpus, and compares two prompts segment by segment', async (t) => {
  const { dir, corpus } = await workspace(t);
  const snapshot = join(dir, 'snapshot');
  assert.deepEqual([(await evaluator('freeze', corpus, snapshot)).entries], [2]);
  const [sharp, lean] = [join(dir, 'sharp'), join(dir, 'lean')];
  assert.deepEqual(await judgedRun(snapshot, sharp), { candidates: 4, pending: 0 });

  await evaluator('label', sharp);
  const labels = join(sharp, 'labels.tsv');
  const humanKeep = { '0:0': '1', '0:3': '0' };
  const [header, ...rows] = readFileSync(labels, 'utf8').trim().split('\n');
  assert.deepEqual(header.split('\t').slice(0, 4), ['key', 'coarse_dropped', 'judge_keep', 'human_keep']);
  assert.deepEqual(rows.map((row) => row.split('\t').slice(0, 3).join(' ')).sort(), ['0:0 0 1', '0:3 1 0', '1:0 0 1', '1:3 1 0']);
  writeFileSync(labels, `${[header, ...rows.map((row) => {
    const cells = row.split('\t');
    cells[3] = humanKeep[cells[0]] ?? '';
    return cells.join('\t');
  })].join('\n')}\n`);

  const { summary } = await evaluator('report', sharp);
  assert.deepEqual(
    [summary.segments, summary.points, summary.gates, summary.judged, summary.coarse_dropped, summary.kept, summary.retention],
    [{ answered: 2, failed: 0, producing: 2 }, 10, { candidate: 4, project_bound: 2, not_verbatim: 4 }, 4, 2, 2, 1],
    'project-bound points, and points whose evidence is made up or spliced across record lines, never reach the judges; covered points drop at the coarse filter',
  );
  assert.deepEqual([summary.coarse_vs_judge, summary.duplicates, summary.human], [
    { dropped_but_judge_kept: 0, passed_but_not_novel: 0 },
    { groups: 0, duplicates: 0, rate: 0 },
    { labeled: 2, agree: 2, judge_precision: 1, human_kept: 1 },
  ]);

  await judgedRun(snapshot, lean, 'lean');
  const { paired } = await evaluator('report', sharp, lean);
  assert.deepEqual(paired, { segments: 2, kept: [2, 0], difference: -2, interval95: [-2, -2], segments_better: { left: 2, right: 0 } });
});

test('the evaluator resumes a failed extraction and keeps a snapshot, a run, labels and comparisons from mixing', async (t) => {
  const { dir, corpus } = await workspace(t);
  const [snapshot, single] = [join(dir, 'snapshot'), join(dir, 'single')];
  await evaluator('freeze', corpus, snapshot);
  await refused(['freeze', corpus, snapshot], /already holds a frozen corpus/);
  writeFileSync(join(dir, 'one.json'), JSON.stringify(JSON.parse(readFileSync(corpus, 'utf8')).slice(0, 1)));
  await evaluator('freeze', join(dir, 'one.json'), single);

  const run = join(dir, 'run');
  assert.deepEqual(await evaluator('extract', snapshot, run, '--prompt', PROMPT, '--model', model('error')), { segments: 2, failed: 2 }, 'an error the model reports with exit 0 is a failed call, not an answer');
  const relativeModel = `"${process.execPath}" ./eval-model.mjs`;
  assert.deepEqual(await evaluatorIn(dirname(FIXTURE), 'extract', snapshot, run, '--prompt', PROMPT, '--model', relativeModel), { segments: 2, failed: 0 }, 'a model command named on the command line runs where the evaluator runs');
  assert.equal(readFileSync(join(run, 'extract.jsonl'), 'utf8').trim().split('\n').length, 4, 'a resumed run asks again only for the segments that failed');
  assert.deepEqual(await evaluator('judge', run, '--baseline-model', model('novote'), '--judge-model', model()), { candidates: 4, pending: 4 }, 'a point missing a coverage vote is not judged');
  assert.deepEqual(await evaluator('judge', run, '--baseline-model', model(), '--judge-model', model('wild')), { candidates: 4, pending: 4 }, 'a verdict scored outside 0 to 2 is not taken');
  assert.deepEqual(await evaluator('judge', run, '--baseline-model', model(), '--judge-model', model('lax')), { candidates: 4, pending: 0 });
  const { summary } = await evaluator('report', run);
  assert.deepEqual(
    [summary.judged, summary.coarse_dropped, summary.kept, summary.duplicates],
    [4, 2, 0, { groups: 0, duplicates: 0, rate: null }],
    'a point whose scores fail the keep rule is dropped, and left out of the duplicate check, whatever the judge answered for keep',
  );
  const sharpVerdict = { transferable: 2, novel: 2, actionable: 2, correct: 2, leak: false, boilerplate: false, keep: true };
  appendFileSync(join(run, 'judged.jsonl'), `${JSON.stringify({ key: '0:0', index: 0, votes: [false, null, null], verdict: sharpVerdict })}\n`);
  assert.equal((await evaluator('report', run)).summary.judged, 3, 'a row without a yes or no from every coverage sample is no judgment');
  assert.deepEqual(await evaluator('judge', run, '--baseline-model', model(), '--judge-model', model('lax')), { candidates: 4, pending: 0 });
  assert.equal((await evaluator('report', run)).summary.judged, 4, 'and the next run judges that point again');
  writeFileSync(join(dir, 'other.md'), 'another prompt');
  await refused(['extract', snapshot, run, '--prompt', join(dir, 'other.md')], /holds a run of another snapshot or prompt/);

  await evaluator('label', run);
  await refused(['label', run], /not overwritten/);

  const other = join(dir, 'other');
  await evaluator('extract', single, other, '--prompt', PROMPT, '--model', model('lean'));
  await refused(['report', run, other], /read different snapshots/);
  const failed = join(dir, 'failed');
  await evaluator('extract', snapshot, failed, '--prompt', PROMPT, '--model', model('error'));
  await refused(['report', run, failed], /share no segment both answered/);
  appendFileSync(join(single, 'corpus.json'), ' ');
  await refused(['extract', single, join(dir, 'late'), '--prompt', PROMPT], /no longer matches its manifest/);
});
