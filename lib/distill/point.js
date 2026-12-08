// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { jsonIn } from './model-json.js';
import { MAX_POINTS } from './point-prompt.js';
import { isCommonKnowledge, screenOf } from './screen.js';

// The model's answer read as 0 to MAX_POINTS atomic points. The shape and the evidence are checked here, so a point the
// Proxy could never accept costs no screening; whether a point is good enough is the Proxy's call.

const SCOPES = ['portable', 'project_bound'];
const TITLE_MAX_CHARS = 80;
const MIN_QUOTE_CHARS = 8;
const QUOTE_MAX_CHARS = 400;
const ACTION_STEPS = 3;
const QUOTES = 3;
const BOUND_IDENTIFIERS = 12;
// The Proxy's field limits, as evolver-core's atomicPoint.ts states them.
const TEXT_LIMITS = {
  surface: { max: 80 },
  trigger: { max: 160 },
  insight: { max: 600, sentences: 3 },
  applies_when: { max: 300, sentences: 1 },
  not_when: { max: 300, sentences: 1 },
};
const STEP_MAX_CHARS = 400;
const IDENTIFIER_MAX_CHARS = 200;
const REQUIRED = ['scope', 'surface', 'trigger', 'insight', 'action', 'applies_when', 'evidence'];
const DEFAULT_NOT_WHEN = 'When the trigger above does not occur.';
const REWRITE_ANSWER_MAX_CHARS = 4000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isMissing = (value) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);
const listOf = (value) => (typeof value === 'string' ? [value] : value);

/** A point's name, as the Proxy titles its Gene. */
export function pointTitleOf({ surface, trigger }) {
  const title = `${String(surface ?? '').trim()}: ${String(trigger ?? '').trim()}`;
  return title.length > TITLE_MAX_CHARS ? `${title.slice(0, TITLE_MAX_CHARS - 1)}…` : title;
}

// Models re-type quotes with other whitespace, quoting and markdown emphasis, and the record writes a line break as ↵;
// none of that makes a quote less verbatim.
const comparable = (text) => String(text).replace(/[\s↵`"'“”‘’*]/gu, '').toLowerCase();

/** Whether every quote is copied from the text of one record line; a quote spliced across lines is not. */
export function isVerbatim(quotes, recordTexts) {
  const lines = recordTexts.map(comparable);
  return Array.isArray(quotes) && quotes.length > 0 && quotes.every((quote) => {
    const wanted = comparable(quote);
    return wanted.length >= MIN_QUOTE_CHARS && lines.some((line) => line.includes(wanted));
  });
}

const SENTENCE_BREAK = /(?<=[.!?])\s+(?=[A-Z\p{Script=Han}`"'(])|(?<=[。！？])\s*(?=\S)/u;
// The Proxy's own test of a step another agent can act on: it names quoted code, an option, a dotted or assigned key,
// a call, a template placeholder, or a camel, snake or screaming case identifier.
const CONCRETE_TOKEN = /`[^`]+`|(?:^|\s)--?[A-Za-z][\w-]*|\w[\w-]*[.:/=@]\w|\w\(|<[\w-]+>|\b[a-z]+[A-Z]\w*|\b\w+_\w+/;

const collapsed = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const sentencesIn = (text) => text.split(SENTENCE_BREAK).filter((part) => part.trim()).length;
const SENTENCE_BREAKS = new RegExp(SENTENCE_BREAK.source, 'gu');
const firstSentencesOf = (text, count) => text.slice(0, [...text.matchAll(SENTENCE_BREAKS)][count - 1]?.index ?? text.length).trimEnd();

function cutAt(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const wordEnd = cut.lastIndexOf(' ');
  return `${(wordEnd > max * 0.6 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

/** `value` within a Proxy text limit, unchanged when it fits: else its first `sentences` sentences, cut at a word to `max` characters. */
function fittedText(value, { max, sentences = Infinity }) {
  const text = collapsed(value);
  if (typeof value !== 'string' || (text.length <= max && sentencesIn(text) <= sentences)) return value;
  return cutAt(sentencesIn(text) > sentences ? firstSentencesOf(text, sentences) : text, max);
}

const fittedList = (value, count, fit) => (Array.isArray(listOf(value)) ? listOf(value).slice(0, count).map(fit) : value);

// A quote is evidence only as copied, so one too long is dropped, never cut.
const keptQuotes = (value) => (Array.isArray(listOf(value))
  ? listOf(value).filter((quote) => typeof quote !== 'string' || quote.length <= QUOTE_MAX_CHARS).slice(0, QUOTES)
  : value);

/**
 * `point` as the Proxy would read it where it can be repaired: text fields cut to their limits, at most three steps
 * and quotes, a lone step or quote as a list, a quote too long to be evidence dropped, and the fields that may go
 * unsaid given their default (a portable point binds no identifiers; `not_when` the trigger's absence).
 */
export function repairedPoint(point) {
  const fitted = Object.fromEntries(Object.entries(TEXT_LIMITS).filter(([field]) => !isMissing(point[field])).map(([field, limits]) => [field, fittedText(point[field], limits)]));
  return {
    ...point,
    ...fitted,
    ...(isMissing(point.not_when) && { not_when: DEFAULT_NOT_WHEN }),
    ...(point.bound_identifiers === undefined && point.scope === 'portable' && { bound_identifiers: [] }),
    ...(point.bound_identifiers !== undefined && { bound_identifiers: fittedList(point.bound_identifiers, BOUND_IDENTIFIERS, (item) => fittedText(item, { max: IDENTIFIER_MAX_CHARS })) }),
    ...(!isMissing(point.action) && { action: fittedList(point.action, ACTION_STEPS, (step) => fittedText(step, { max: STEP_MAX_CHARS })) }),
    ...(!isMissing(point.evidence) && { evidence: keptQuotes(point.evidence) }),
  };
}

const missingFieldsOf = (point) => [...REQUIRED, ...(point.scope === 'project_bound' ? ['bound_identifiers'] : [])].filter((field) => isMissing(point[field]));

/**
 * The model's answer as `{ points, reason? }`, each point repaired (see `repairedPoint`) and only the first
 * MAX_POINTS counted, with `problem` saying what no repair can fix: no JSON object, no `insights` list (then there
 * are no points), or a point that leaves a required field unsaid.
 */
export function pointsAnswerOf(reply) {
  const value = jsonIn(reply);
  if (!value) return { problem: 'it holds no JSON object' };
  if (!Array.isArray(value.insights)) return { problem: 'its JSON object has no "insights" list' };
  const points = value.insights.filter(isObject).slice(0, MAX_POINTS).map(repairedPoint);
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  const unsaid = points.flatMap((point, index) => {
    const missing = missingFieldsOf(point);
    return missing.length > 0 ? [`insights[${index}] has no ${missing.map((field) => `"${field}"`).join(', ')}`] : [];
  });
  return { points, ...(reason && { reason }), ...(unsaid.length > 0 && { problem: unsaid.join('; ') }) };
}

/** The reply as `{ points, reason? }` (see `pointsAnswerOf`), or null when it holds no `{"insights": [...]}`. */
export function pointsReplyOf(reply) {
  const { points, reason } = pointsAnswerOf(reply);
  return points ? { points, ...(reason && { reason }) } : null;
}

/** The distillation `prompt` asked once more, after an `answer` no repair could use, naming its `problem`. */
export function rewritePromptOf(prompt, answer, problem) {
  return [
    prompt.trimEnd(),
    '',
    'YOUR PREVIOUS ANSWER (could not be used):',
    String(answer ?? '').slice(0, REWRITE_ANSWER_MAX_CHARS),
    '',
    `It could not be used because ${problem}. Answer again with only the JSON object the rules above describe.`,
    '',
  ].join('\n');
}
const isText = (value, max, { min = 1, sentences = Infinity } = {}) => {
  const text = collapsed(value);
  return text.length >= min && text.length <= max && sentencesIn(text) <= sentences;
};
const isTextList = (value, { min, max, chars }) => Array.isArray(value) && value.length >= min && value.length <= max && value.every((item) => isText(item, chars));
const isActionList = (value) => isTextList(value, { min: 1, max: 3, chars: 400 }) && value.some((step) => CONCRETE_TOKEN.test(collapsed(step)));

function boundProblemOf({ scope, bound_identifiers: bound = [] }) {
  return isTextList(bound, scope === 'project_bound' ? { min: 1, max: 12, chars: 200 } : { min: 0, max: 0, chars: 0 }) ? null : 'point.bound_identifiers';
}

function shapeProblemOf(point) {
  if (!SCOPES.includes(point.scope)) return 'point.scope';
  return boundProblemOf(point)
    || (!isText(point.surface, 80) && 'point.surface')
    || (!isText(point.trigger, 160) && 'point.trigger')
    || (!isText(point.insight, 600, { min: 20, sentences: 3 }) && 'point.insight')
    || (!isActionList(point.action) && 'point.action')
    || (!isText(point.applies_when, 300, { sentences: 1 }) && 'point.applies_when')
    || (!isText(point.not_when, 300, { sentences: 1 }) && 'point.not_when')
    || (!isTextList(point.evidence, { min: 1, max: 3, chars: QUOTE_MAX_CHARS }) && 'point.evidence')
    || null;
}

/**
 * Why the Proxy would refuse `point` before judging it, as `{ reason, field }` in its words, or null: a field out of
 * shape (`ir_invalid`), or a quote that is not copied from one line of `record` (`evidence_not_verbatim`).
 */
export function pointProblemOf(point, record) {
  const field = shapeProblemOf(point);
  if (field) return { reason: 'ir_invalid', field };
  const texts = record.map((line) => line.text);
  const forged = point.evidence.findIndex((quote) => !isVerbatim([quote], texts));
  return forged < 0 ? null : { reason: 'evidence_not_verbatim', field: `point.evidence[${forged}]` };
}

/**
 * What becomes of `point`, drawn from `record`, before it is sent: `{ status: 'sendable', screen }` (null for a
 * project-bound point); `rejected`, with `{ reason, field }`, for a refusal the Proxy would answer too, `not_novel`
 * once most trigger-only answers cover it, or `unscreened` when no model outside the conversation can answer them
 * (`ask` is null); `failed` when a coverage judgment was no yes or no. `ask(prompt) → answer` throws as its model does.
 */
export async function sendableOf(point, { record, ask }) {
  const problem = pointProblemOf(point, record);
  if (problem) return { status: 'rejected', ...problem };
  if (point.scope === 'project_bound') return { status: 'sendable', screen: null };
  if (!ask) return { status: 'rejected', reason: 'unscreened', field: 'screen' };
  const screen = await screenOf(point, ask);
  if (!screen) return { status: 'failed', reason: 'screen_unparsed' };
  if (isCommonKnowledge(screen.samples.map(({ covered }) => covered))) return { status: 'rejected', reason: 'not_novel', field: 'screen.samples' };
  return { status: 'sendable', screen };
}
