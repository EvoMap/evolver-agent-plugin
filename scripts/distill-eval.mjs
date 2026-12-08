#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// The offline evaluator for distillation: freezes a calibration corpus, extracts knowledge points from it with a
// candidate prompt (the plugin's own, or other rules in its frame from --prompt), has them judged blind, and compares runs segment by segment on the same frozen sessions.
//
//   node scripts/distill-eval.mjs freeze <corpus.json> <snapshot-dir>
//   node scripts/distill-eval.mjs extract <snapshot-dir> <run-dir> [--prompt <file>] [--model "<cmd>"] [--limit <n>] [--concurrency <n>]
//   node scripts/distill-eval.mjs judge <run-dir> [--baseline-model "<cmd>"] [--judge-model "<cmd>"] [--concurrency <n>]
//   node scripts/distill-eval.mjs label <run-dir>
//   node scripts/distill-eval.mjs report <run-dir> [<other-run-dir>]
//
// A model command reads the prompt on stdin and prints the answer, or `{ "result": "<answer>" }`. The default Claude
// commands load no settings, plugins, hooks or MCP servers and run outside any project, so nothing but the prompt
// reaches the model: a trigger-only baseline that a plugin fed memory would not be one. Export gateway or model
// variables in the shell. A command passed with --model runs where this script runs, so its relative paths hold. Snapshots and runs
// hold the person's own sessions: keep them on this machine, outside the repository. `extract` and `judge` resume
// where an earlier run stopped or failed.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { rangeOfCorpusEntry } from '../lib/distill/corpus.js';
import { jsonIn } from '../lib/distill/model-json.js';
import { isVerbatim } from '../lib/distill/point.js';
import { POINT_RULES, pointPromptOf } from '../lib/distill/point-prompt.js';
import { sessionRecordOf } from '../lib/distill/record.js';
import { baselinePromptOf, coveredPromptOf, SCREEN_SAMPLES } from '../lib/distill/screen.js';
import { withoutSecrets } from '../lib/redact.js';
import { candidatesOf, isCoarseDropped, isJudged, isKept, isVerdict, latestByKey, pairedComparisonOf, runSummaryOf } from './distill-eval/measure.mjs';
import { duplicatesPromptOf, judgePromptOf } from './distill-eval/prompts.mjs';
import { isStopped, modelAnswer } from './model-answer.mjs';

const ISOLATED_CLAUDE = 'claude -p --output-format json --max-turns 1 --tools "" --strict-mcp-config --setting-sources ""';
const DEFAULT_MODELS = {
  extract: `${ISOLATED_CLAUDE} --model sonnet`,
  baseline: `${ISOLATED_CLAUDE} --model sonnet`,
  judge: `${ISOLATED_CLAUDE} --model opus`,
};
const modelOf = (given, role) => (given ? { command: given } : { command: DEFAULT_MODELS[role], cwd: tmpdir() });
const answerOf = (model, prompt) => modelAnswer(model.command, prompt, { cwd: model.cwd });
const DEFAULT_CONCURRENCY = 3;
const LABEL_COLUMNS = ['key', 'coarse_dropped', 'judge_keep', 'human_keep', 'surface', 'trigger', 'insight', 'action'];

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const readJsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const appendJsonl = (path, row) => appendFileSync(path, `${JSON.stringify(row)}\n`);
const printJson = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const messageOf = (error) => withoutSecrets(String(error?.message ?? error));

const files = (runDir) => ({
  run: join(runDir, 'run.json'),
  extracted: join(runDir, 'extract.jsonl'),
  judged: join(runDir, 'judged.jsonl'),
  duplicates: join(runDir, 'duplicates.json'),
  labels: join(runDir, 'labels.tsv'),
});

function countOf(text, name, fallback) {
  if (text === undefined) return fallback;
  const count = Number(text);
  if (!Number.isInteger(count) || count < 1) throw new Error(`--${name} takes a whole number, 1 or more, not ${text}`);
  return count;
}

async function inPool(items, size, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length && !isStopped()) await work(items[next++]);
  }));
  if (isStopped()) throw new Error('stopped');
}

function freeze([corpusPath, snapshotDir]) {
  if (!corpusPath || !snapshotDir) throw new Error('Usage: distill-eval.mjs freeze <corpus.json> <snapshot-dir>');
  const target = join(snapshotDir, 'corpus.json');
  if (existsSync(target)) throw new Error(`${snapshotDir} already holds a frozen corpus; freeze into a new directory`);
  const bytes = readFileSync(corpusPath);
  const corpus = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(corpus)) throw new Error(`${corpusPath} is not a calibration corpus (a JSON array of entries)`);
  mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
  writeFileSync(target, bytes, { mode: 0o600 });
  const manifest = { frozen_at: new Date().toISOString(), sha256: sha256Of(bytes), entries: corpus.length, sessions: new Set(corpus.map((entry) => entry.session_id)).size };
  writeFileSync(join(snapshotDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  printJson(manifest);
}

function frozenCorpusOf(snapshotDir) {
  const bytes = readFileSync(join(snapshotDir, 'corpus.json'));
  const { sha256 } = readJson(join(snapshotDir, 'manifest.json'));
  if (sha256Of(bytes) !== sha256) throw new Error(`${snapshotDir}/corpus.json no longer matches its manifest; freeze the corpus again`);
  return { sha256, corpus: JSON.parse(bytes.toString('utf8')) };
}

function startedRun(runDir, run) {
  const path = files(runDir).run;
  if (existsSync(path)) {
    const saved = readJson(path);
    if (saved.snapshot_sha256 !== run.snapshot_sha256 || saved.prompt_sha256 !== run.prompt_sha256) {
      throw new Error(`${runDir} holds a run of another snapshot or prompt; use a new run directory`);
    }
    return;
  }
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify({ ...run, started_at: new Date().toISOString() }, null, 2)}\n`);
}

async function extractedRow({ entry, index }, { instructions, model }) {
  const row = { index, session_id: entry.session_id };
  // sessionRecordOf redacts every turn again by today's rules, so the model reads what the plugin itself would send.
  const { record } = sessionRecordOf(rangeOfCorpusEntry(entry));
  let answer;
  try {
    answer = await answerOf(model, pointPromptOf({ record, rules: instructions }));
  } catch (error) {
    return { ...row, error: messageOf(error) };
  }
  const parsed = jsonIn(answer);
  if (!Array.isArray(parsed?.insights)) return { ...row, error: 'unparsed' };
  const points = parsed.insights.map((point) => ({ ...point, evidence_ok: isVerbatim(point.evidence, record.map((line) => line.text)) }));
  return { ...row, points, ...(parsed.reason && { reason: String(parsed.reason) }) };
}

async function extract([snapshotDir, runDir], values) {
  if (!snapshotDir || !runDir) throw new Error('Usage: distill-eval.mjs extract <snapshot-dir> <run-dir> [--prompt <file>]');
  const limit = countOf(values.limit, 'limit', Infinity);
  const concurrency = countOf(values.concurrency, 'concurrency', DEFAULT_CONCURRENCY);
  const { sha256, corpus } = frozenCorpusOf(snapshotDir);
  const instructions = values.prompt ? readFileSync(values.prompt, 'utf8') : POINT_RULES;
  const model = modelOf(values.model, 'extract');
  const promptSha256 = sha256Of(pointPromptOf({ record: [], rules: instructions }));
  startedRun(runDir, { snapshot_sha256: sha256, prompt_sha256: promptSha256, prompt: values.prompt ?? 'the plugin\'s own rules', model: withoutSecrets(model.command) });
  const path = files(runDir).extracted;
  const done = new Set(latestByKey(readJsonl(path), (row) => row.index).filter((row) => !row.error).map((row) => row.index));
  const todo = corpus.slice(0, limit).map((entry, index) => ({ entry, index })).filter(({ entry, index }) => !done.has(index) && entry.turns?.length > 0);
  await inPool(todo, concurrency, async (item) => appendJsonl(path, await extractedRow(item, { instructions, model })));
  const rows = latestByKey(readJsonl(path), (row) => row.index);
  printJson({ segments: rows.length, failed: rows.filter((row) => row.error).length });
}

async function judgedRow({ key, index, point }, { baselineModel, judgeModel }) {
  try {
    const answers = [];
    const votes = [];
    for (let sample = 0; sample < SCREEN_SAMPLES; sample += 1) {
      const answer = await answerOf(baselineModel, baselinePromptOf(point));
      const covered = jsonIn(await answerOf(baselineModel, coveredPromptOf(point, answer)))?.covered;
      answers.push(answer);
      votes.push(covered);
    }
    if (!votes.every((vote) => typeof vote === 'boolean')) return { key, index, votes: [], verdict: null, error: 'unparsed_vote' };
    const verdict = jsonIn(await answerOf(judgeModel, judgePromptOf(point, answers[0])));
    if (!isVerdict(verdict)) return { key, index, votes, verdict: null, error: 'unparsed' };
    return { key, index, votes, verdict, baseline: answers[0].slice(0, 600) };
  } catch (error) {
    return { key, index, votes: [], verdict: null, error: messageOf(error) };
  }
}

function groupsIn(answer, keys) {
  const groups = Array.isArray(answer?.groups) ? answer.groups : [];
  return groups
    .map((group) => [...new Set((Array.isArray(group) ? group : []).filter((at) => Number.isInteger(at) && at >= 0 && at < keys.length))].map((at) => keys[at]))
    .filter((group) => group.length >= 2);
}

async function writeDuplicates(runDir, candidates, judged, judgeModel) {
  const path = files(runDir).duplicates;
  const keptKeys = judged.filter(isKept).map((row) => row.key);
  if (existsSync(path) && JSON.stringify(readJson(path).kept_keys) === JSON.stringify(keptKeys)) return;
  const pointOf = new Map(candidates.map(({ key, point }) => [key, point]));
  const groups = keptKeys.length > 1 ? groupsIn(jsonIn(await answerOf(judgeModel, duplicatesPromptOf(keptKeys.map((key) => pointOf.get(key))))), keptKeys) : [];
  writeFileSync(path, `${JSON.stringify({ kept_keys: keptKeys, groups }, null, 2)}\n`);
}

async function judge([runDir], values) {
  if (!runDir || !existsSync(files(runDir).run)) throw new Error('Usage: distill-eval.mjs judge <run-dir> (a directory extract wrote)');
  const concurrency = countOf(values.concurrency, 'concurrency', DEFAULT_CONCURRENCY);
  const models = { baselineModel: modelOf(values['baseline-model'], 'baseline'), judgeModel: modelOf(values['judge-model'], 'judge') };
  const candidates = candidatesOf(latestByKey(readJsonl(files(runDir).extracted), (row) => row.index));
  const path = files(runDir).judged;
  const judgedKeys = () => new Set(latestByKey(readJsonl(path), (row) => row.key).filter(isJudged).map((row) => row.key));
  const done = judgedKeys();
  await inPool(candidates.filter(({ key }) => !done.has(key)), concurrency, async (candidate) => appendJsonl(path, await judgedRow(candidate, models)));
  const pending = candidates.filter(({ key }) => !judgedKeys().has(key)).length;
  if (pending === 0) await writeDuplicates(runDir, candidates, latestByKey(readJsonl(path), (row) => row.key), models.judgeModel);
  printJson({ candidates: candidates.length, pending });
}

const cellOf = (value) => String(Array.isArray(value) ? value.join(' / ') : value ?? '').replace(/[\t\r\n]+/g, ' ');

function label([runDir]) {
  if (!runDir) throw new Error('Usage: distill-eval.mjs label <run-dir>');
  const { labels: path, judged, extracted } = files(runDir);
  if (existsSync(path)) throw new Error(`${path} already exists; it may hold labels, so it is not overwritten`);
  const pointOf = new Map(candidatesOf(latestByKey(readJsonl(extracted), (row) => row.index)).map(({ key, point }) => [key, point]));
  const rows = latestByKey(readJsonl(judged), (row) => row.key).filter(isJudged).map((row) => {
    const point = pointOf.get(row.key);
    return [row.key, Number(isCoarseDropped(row.votes)), Number(isKept(row)), '', point.surface, point.trigger, point.insight, point.action].map(cellOf).join('\t');
  });
  writeFileSync(path, `${[LABEL_COLUMNS.join('\t'), ...rows].join('\n')}\n`);
  printJson({ labels: path, rows: rows.length, fill: 'human_keep with 1 (keep) or 0 (drop)' });
}

const HUMAN_KEEP = { 1: true, y: true, yes: true, true: true, 0: false, n: false, no: false, false: false };

function labelsOf(path) {
  if (!existsSync(path)) return [];
  const [header, ...lines] = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => line.split('\t'));
  const keyAt = header.indexOf('key');
  const humanAt = header.indexOf('human_keep');
  return lines.map((cells) => ({ key: cells[keyAt], human_keep: HUMAN_KEEP[String(cells[humanAt] ?? '').trim().toLowerCase()] }));
}

function runDataOf(runDir) {
  const paths = files(runDir);
  if (!existsSync(paths.run)) throw new Error(`${runDir} is not a run directory`);
  return {
    run: readJson(paths.run),
    extracted: latestByKey(readJsonl(paths.extracted), (row) => row.index),
    judged: latestByKey(readJsonl(paths.judged), (row) => row.key),
    duplicates: existsSync(paths.duplicates) ? readJson(paths.duplicates) : null,
    labels: labelsOf(paths.labels),
  };
}

function report([runDir, otherDir]) {
  if (!runDir) throw new Error('Usage: distill-eval.mjs report <run-dir> [<other-run-dir>]');
  const left = runDataOf(runDir);
  if (!otherDir) return printJson({ run: left.run, summary: runSummaryOf(left) });
  const right = runDataOf(otherDir);
  if (left.run.snapshot_sha256 !== right.run.snapshot_sha256) throw new Error('the runs read different snapshots; compare runs of the same frozen corpus');
  return printJson({
    left: { run: left.run, summary: runSummaryOf(left) },
    right: { run: right.run, summary: runSummaryOf(right) },
    paired: pairedComparisonOf(left, right),
  });
}

const COMMANDS = { freeze, extract, judge, label, report };

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { prompt: { type: 'string' }, model: { type: 'string' }, 'baseline-model': { type: 'string' }, 'judge-model': { type: 'string' }, limit: { type: 'string' }, concurrency: { type: 'string' } },
  });
  const [command, ...rest] = positionals;
  if (!COMMANDS[command]) throw new Error(`Usage: distill-eval.mjs <${Object.keys(COMMANDS).join('|')}> ...`);
  await COMMANDS[command](rest, values);
}

main().catch((error) => {
  process.stderr.write(`${messageOf(error)}\n`);
  process.exitCode = 1;
});
