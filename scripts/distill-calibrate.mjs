#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

// Runs the current gate, prompt and Proxy rules over a calibration corpus (`<state>/<host>-distill-corpus.json`) and
// prints one JSON report, so a change to any of them can be compared with the last on the same sessions:
//
//   node scripts/distill-calibrate.mjs <corpus.json> [--model "<command>"] [--proxy <url>] [--limit <n>]
//
// `--model` reads the prompt on stdin and prints the answer, or `{ "result": "<answer>" }` (default
// `claude -p --output-format json`); it also answers the screen of each portable point. Every point the plugin would
// send goes to `POST /conversation/distill` with `persist: false`, so the Proxy judges it and keeps nothing.

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { distillationOf } from '../lib/app/distill-run.js';
import { rangeOfCorpusEntry } from '../lib/distill/corpus.js';
import { pointsReplyOf, pointTitleOf, sendableOf } from '../lib/distill/point.js';
import { POINT_VERSION } from '../lib/distill/point-prompt.js';
import { pointBodyOf } from '../lib/distill/request.js';
import { distillResultOf } from '../lib/distill/result.js';
import { withoutSecrets } from '../lib/redact.js';
import { proxyFetchOf } from '../lib/runtime/proxy.js';
import { isStopped, modelAnswer } from './model-answer.mjs';

const DEFAULT_MODEL = 'claude -p --output-format json';
const PROXY_TIMEOUT_MS = 120_000;

function proxyOf(url) {
  if (!url) {
    const proxyFetch = proxyFetchOf(process.env);
    return (method, path, body) => proxyFetch(method, path, body, { timeoutMs: PROXY_TIMEOUT_MS });
  }
  return async (method, path, body) => {
    try {
      const response = await fetch(url.replace(/\/+$/, '') + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(PROXY_TIMEOUT_MS) });
      const text = await response.text();
      const parsed = text ? JSON.parse(text) : null;
      return response.ok ? { ok: true, data: parsed } : { ok: false, error: `HTTP ${response.status}`, data: parsed };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  };
}

const counted = (counts, key) => ({ ...counts, [key]: (counts[key] ?? 0) + 1 });

async function calibratedPoint(point, { entry, distillation, model, proxy }) {
  const title = pointTitleOf(point);
  const facts = { title, scope: point.scope };
  const ask = (prompt) => modelAnswer(model, prompt);
  let sendable;
  try {
    sendable = await sendableOf(point, { record: distillation.session.record, ask });
  } catch (error) {
    return { ...facts, status: 'failed', reason: 'model_failed', error: withoutSecrets(String(error?.message ?? error)) };
  }
  const screened = sendable.screen ? { covered: sendable.screen.samples.filter(({ covered }) => covered).length } : {};
  if (sendable.status !== 'sendable') return { ...facts, ...sendable, ...(sendable.status === 'rejected' && { by: 'plugin' }) };
  const body = pointBodyOf({ platform: entry.platform, sessionId: entry.session_id, trigger: entry.trigger, session: distillation.session, point, screen: sendable.screen, persist: false });
  const { draft, data, ...result } = distillResultOf(await proxy('POST', '/conversation/distill', body), { title, sessionId: entry.session_id }, Date.now());
  return { ...facts, ...result, ...screened };
}

async function calibratedEntry(entry, { model, proxy }) {
  const distillation = distillationOf(rangeOfCorpusEntry(entry));
  if (!distillation.gate.passed) return { gate: distillation.gate, points: [] };
  let reply;
  try {
    reply = pointsReplyOf(await modelAnswer(model, distillation.prompt));
  } catch (error) {
    return { gate: distillation.gate, model: 'failed', error: String(error?.message ?? error), points: [] };
  }
  if (!reply) return { gate: distillation.gate, model: 'unparsed', points: [] };
  if (reply.points.length === 0) return { gate: distillation.gate, model: 'declined', points: [] };
  const points = [];
  for (const point of reply.points) points.push(await calibratedPoint(point, { entry, distillation, model, proxy }));
  return { gate: distillation.gate, model: 'answered', points };
}

function reportOf(corpusPath, model, calibrated) {
  const points = calibrated.flatMap(({ entry, points: list }) => list.map((point) => ({ session_id: entry.session_id, ...point })));
  const passed = calibrated.filter(({ gate }) => gate.passed).length;
  return {
    corpus: corpusPath,
    prompt_version: POINT_VERSION,
    model: withoutSecrets(model),
    entries: calibrated.length,
    gate: { passed, pass_rate: calibrated.length > 0 ? Number((passed / calibrated.length).toFixed(3)) : 0, below: calibrated.filter(({ gate }) => !gate.passed).reduce((counts, { gate }) => counted(counts, gate.reason), {}) },
    model_answers: calibrated.filter(({ model: answer }) => answer).reduce((counts, { model: answer }) => counted(counts, answer), {}),
    points: points.length,
    scopes: points.reduce((counts, point) => counted(counts, point.scope), {}),
    outcomes: points.reduce((counts, point) => counted(counts, point.status), {}),
    rejection_reasons: points.filter((point) => point.status === 'rejected').reduce((counts, point) => counted(counts, point.reason), {}),
    per_point: points,
  };
}

function limitOf(text) {
  if (text === undefined) return Infinity;
  const limit = Number(text);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit takes a whole number of entries, 1 or more, not ${text}`);
  return limit;
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { model: { type: 'string', default: DEFAULT_MODEL }, proxy: { type: 'string' }, limit: { type: 'string' } } });
  const [corpusPath] = positionals;
  if (!corpusPath) throw new Error('Usage: node scripts/distill-calibrate.mjs <corpus.json> [--model "<command>"] [--proxy <url>] [--limit <n>]');
  const limit = limitOf(values.limit);
  const corpus = JSON.parse(readFileSync(corpusPath, 'utf8'));
  const entries = (Array.isArray(corpus) ? corpus : []).slice(-limit);
  const proxy = proxyOf(values.proxy);
  const calibrated = [];
  for (const entry of entries) {
    calibrated.push({ entry, ...(await calibratedEntry(entry, { model: values.model, proxy })) });
    if (isStopped()) throw new Error('stopped');
  }
  process.stdout.write(`${JSON.stringify(reportOf(corpusPath, values.model, calibrated), null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? error}\n`);
  process.exitCode = 1;
});
