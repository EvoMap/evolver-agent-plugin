#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// The offline evaluator for distillation: freezes a calibration corpus, extracts key methods from it with a candidate
// prompt (the plugin's own, or other rules in its frame from --prompt), lays them out for a person to label, and
// compares runs segment by segment on the same frozen sessions.
//
//   node scripts/distill-eval.mjs freeze <corpus.json> <snapshot-dir>
//   node scripts/distill-eval.mjs extract <snapshot-dir> <run-dir> [--prompt <file>] [--model "<cmd>"] [--limit <n>] [--concurrency <n>]
//   node scripts/distill-eval.mjs label <run-dir>
//   node scripts/distill-eval.mjs report <run-dir> [<other-run-dir>]
//
// A model command reads the prompt on stdin and prints the answer, or `{ "result": "<answer>" }`. The default Claude
// command loads no settings, plugins, hooks or MCP servers and runs outside any project, so nothing but the prompt
// reaches the model. Export gateway or model variables in the shell. A command passed with --model runs where this
// script runs, so its relative paths hold. Snapshots and runs hold the person's own sessions: keep them on this
// machine, outside the repository. `extract` resumes where an earlier run stopped or failed.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { rangeOfCorpusEntry } from '../lib/distill/corpus.js';
import { methodsAnswerOf, sendableOf } from '../lib/distill/method.js';
import { METHOD_RULES, methodPromptOf } from '../lib/distill/method-prompt.js';
import { sessionRecordOf } from '../lib/distill/record.js';
import { withoutSecrets } from '../lib/redact.js';
import { candidatesOf, latestByKey, pairedComparisonOf, runSummaryOf } from './distill-eval/measure.mjs';
import { isStopped, modelAnswer } from './model-answer.mjs';

const ISOLATED_CLAUDE = 'claude -p --output-format json --max-turns 1 --tools "" --strict-mcp-config --setting-sources ""';
const DEFAULT_MODEL = `${ISOLATED_CLAUDE} --model sonnet`;
const modelOf = (given) => (given ? { command: given } : { command: DEFAULT_MODEL, cwd: tmpdir() });
const answerOf = (model, prompt) => modelAnswer(model.command, prompt, { cwd: model.cwd });
const DEFAULT_CONCURRENCY = 3;
const LABEL_COLUMNS = ['key', 'human_keep', 'title', 'signals', 'strategy', 'validation', 'check'];

const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const readJsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const appendJsonl = (path, row) => appendFileSync(path, `${JSON.stringify(row)}\n`);
const printJson = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const messageOf = (error) => withoutSecrets(String(error?.message ?? error));

const files = (runDir) => ({
  run: join(runDir, 'run.json'),
  extracted: join(runDir, 'extract.jsonl'),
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
    answer = await answerOf(model, methodPromptOf({ record, rules: instructions }));
  } catch (error) {
    return { ...row, error: messageOf(error) };
  }
  const parsed = methodsAnswerOf(answer);
  if (!parsed.methods) return { ...row, error: 'unparsed' };
  const methods = parsed.methods.map((method) => ({ method, ...sendableOf(method, record) }));
  return { ...row, methods, ...(parsed.reason && { reason: parsed.reason }) };
}

async function extract([snapshotDir, runDir], values) {
  if (!snapshotDir || !runDir) throw new Error('Usage: distill-eval.mjs extract <snapshot-dir> <run-dir> [--prompt <file>]');
  const limit = countOf(values.limit, 'limit', Infinity);
  const concurrency = countOf(values.concurrency, 'concurrency', DEFAULT_CONCURRENCY);
  const { sha256, corpus } = frozenCorpusOf(snapshotDir);
  const instructions = values.prompt ? readFileSync(values.prompt, 'utf8') : METHOD_RULES;
  const model = modelOf(values.model);
  const promptSha256 = sha256Of(methodPromptOf({ record: [], rules: instructions }));
  startedRun(runDir, { snapshot_sha256: sha256, prompt_sha256: promptSha256, prompt: values.prompt ?? 'the plugin\'s own rules', model: withoutSecrets(model.command) });
  const path = files(runDir).extracted;
  const done = new Set(latestByKey(readJsonl(path), (row) => row.index).filter((row) => !row.error).map((row) => row.index));
  const todo = corpus.slice(0, limit).map((entry, index) => ({ entry, index })).filter(({ entry, index }) => !done.has(index) && entry.turns?.length > 0);
  await inPool(todo, concurrency, async (item) => appendJsonl(path, await extractedRow(item, { instructions, model })));
  const rows = latestByKey(readJsonl(path), (row) => row.index);
  printJson({ segments: rows.length, failed: rows.filter((row) => row.error).length });
}

const cellOf = (value) => String(Array.isArray(value) ? value.join(' / ') : value ?? '').replace(/[\t\r\n]+/g, ' ');

function label([runDir]) {
  if (!runDir) throw new Error('Usage: distill-eval.mjs label <run-dir>');
  const { labels: path, extracted } = files(runDir);
  if (existsSync(path)) throw new Error(`${path} already exists; it may hold labels, so it is not overwritten`);
  const rows = candidatesOf(latestByKey(readJsonl(extracted), (row) => row.index)).map(({ key, method: { method } }) => {
    const { gene, capsule } = method;
    return [key, '', gene.title, gene.signals, gene.strategy, gene.validation, capsule.check?.cmd].map(cellOf).join('\t');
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

const COMMANDS = { freeze, extract, label, report };

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { prompt: { type: 'string' }, model: { type: 'string' }, limit: { type: 'string' }, concurrency: { type: 'string' } },
  });
  const [command, ...rest] = positionals;
  if (!COMMANDS[command]) throw new Error(`Usage: distill-eval.mjs <${Object.keys(COMMANDS).join('|')}> ...`);
  await COMMANDS[command](rest, values);
}

main().catch((error) => {
  process.stderr.write(`${messageOf(error)}\n`);
  process.exitCode = 1;
});
