// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { jsonIn } from './model-json.js';
import { MAX_METHODS } from './method-prompt.js';

// The model's answer read as 0 to MAX_METHODS key methods. The shape is checked here, so a method the Proxy could never
// accept costs no request; whether a method is good enough is the Proxy's call.

// The Proxy's field limits, as evolver-core's keyMethod.ts states them.
const LIMITS = {
  title: 80,
  signals: { min: 3, max: 6, chars: 160 },
  summary: { min: 20, max: 600 },
  strategy: { min: 3, max: Infinity, chars: 400 },
  validation: 300,
  avoid: { min: 0, max: 4, chars: 300 },
  case: { min: 20, max: 600 },
  commands: 5,
  commandChars: 1000,
  refs: 20,
};
const RECORD_REF = /^R\d{1,5}$/;
// What recall injects of one Gene, as evolver-core's localRecall.ts counts it: each line trimmed, counted up to 400.
const RECALL_STRATEGY_BUDGET_CHARS = 4000;
const RECALL_LINE_MAX_CHARS = 400;
const REQUIRED_GENE = ['title', 'signals', 'summary', 'strategy', 'validation'];
const REWRITE_ANSWER_MAX_CHARS = 4000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isMissing = (value) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);
const listOf = (value) => (typeof value === 'string' ? [value] : value);
const collapsed = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

/** A method's name, as the Proxy titles its Gene. */
export const methodTitleOf = (method) => collapsed(method?.gene?.title);

// Models re-type quotes with other whitespace, quoting and markdown emphasis, and the record writes a line break as ↵;
// none of that makes a quote less verbatim.
const comparable = (text) => String(text).replace(/[\s↵`"'“”‘’*]/gu, '').toLowerCase();

/** Whether `command` is copied from the text of one record line; one spliced across lines is not. */
export function isVerbatim(command, recordTexts) {
  const wanted = comparable(command);
  return wanted.length > 0 && recordTexts.some((text) => comparable(text).includes(wanted));
}

function cutAt(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const wordEnd = cut.lastIndexOf(' ');
  return `${(wordEnd > max * 0.6 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

/** `value` unchanged when it fits `max` characters, else cut at a word; the `(not in record) ` mark is a prefix, so it stays. */
const fittedText = (value, max) => (typeof value !== 'string' || collapsed(value).length <= max ? value : cutAt(collapsed(value), max));

const fittedList = (value, { max, chars }) => (Array.isArray(listOf(value)) ? listOf(value).slice(0, max).map((item) => fittedText(item, chars)) : value);

function repairedGene(gene) {
  if (!isObject(gene)) return gene;
  return {
    ...gene,
    ...(!isMissing(gene.title) && { title: fittedText(gene.title, LIMITS.title) }),
    ...(!isMissing(gene.signals) && { signals: fittedList(gene.signals, LIMITS.signals) }),
    ...(!isMissing(gene.summary) && { summary: fittedText(gene.summary, LIMITS.summary.max) }),
    ...(!isMissing(gene.strategy) && { strategy: fittedList(gene.strategy, LIMITS.strategy) }),
    ...(!isMissing(gene.validation) && { validation: fittedText(gene.validation, LIMITS.validation) }),
    avoid: isMissing(gene.avoid) ? [] : fittedList(gene.avoid, LIMITS.avoid),
  };
}

function repairedCapsule(capsule) {
  if (!isObject(capsule)) return capsule;
  return {
    ...capsule,
    ...(!isMissing(capsule.case) && { case: fittedText(capsule.case, LIMITS.case.max) }),
    commands: Array.isArray(capsule.commands) ? capsule.commands : [],
    check: capsule.check ?? null,
    refs: Array.isArray(capsule.refs) ? capsule.refs.filter((ref) => RECORD_REF.test(ref)).slice(0, LIMITS.refs) : [],
  };
}

/** `method` as the Proxy would read it where only length is wrong: text cut to its limit, lists to their count, the optional parts given their empty default. */
export const repairedMethod = (method) => ({ ...method, gene: repairedGene(method.gene), capsule: repairedCapsule(method.capsule) });

/** The Gene's strategy as the Proxy compiles and recall injects it: the steps, the moves to avoid, then the check. */
const strategyLinesOf = (gene) => [...gene.strategy, ...gene.avoid.map((move) => `Avoid: ${move}`), `Validate: ${gene.validation}`];
const injectedChars = (lines) => lines.reduce((total, line) => total + Math.min(String(line).trim().length, RECALL_LINE_MAX_CHARS), 0);

function isOverRecallBudget(gene) {
  const complete = isObject(gene) && Array.isArray(gene.strategy) && Array.isArray(gene.avoid) && typeof gene.validation === 'string';
  return complete && injectedChars(strategyLinesOf(gene)) > RECALL_STRATEGY_BUDGET_CHARS;
}

function missingFieldsOf({ gene, capsule }) {
  const missing = isObject(gene) ? REQUIRED_GENE.filter((field) => isMissing(gene[field])).map((field) => `gene.${field}`) : ['gene'];
  if (!isObject(capsule)) return [...missing, 'capsule'];
  return isMissing(capsule.case) ? [...missing, 'capsule.case'] : missing;
}

/**
 * The model's answer as `{ methods, reason? }`, each method repaired (see `repairedMethod`) and only the first
 * MAX_METHODS counted, with `problem` saying what no repair can fix: no JSON object, no `methods` list (then there
 * are no methods), a method that leaves a required field unsaid, or one whose strategy recall could never inject.
 */
export function methodsAnswerOf(reply) {
  const value = jsonIn(reply);
  if (!value) return { problem: 'it holds no JSON object' };
  if (!Array.isArray(value.methods)) return { problem: 'its JSON object has no "methods" list' };
  const methods = value.methods.filter(isObject).slice(0, MAX_METHODS).map(repairedMethod);
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  const unsaid = methods.flatMap((method, index) => {
    const missing = missingFieldsOf(method);
    if (missing.length > 0) return [`methods[${index}] has no ${missing.map((field) => `"${field}"`).join(', ')}`];
    return isOverRecallBudget(method.gene)
      ? [`methods[${index}] has a strategy, avoid and validation over ${RECALL_STRATEGY_BUDGET_CHARS} characters together, so recall could never inject it; write fewer, shorter steps`]
      : [];
  });
  return { methods, ...(reason && { reason }), ...(unsaid.length > 0 && { problem: unsaid.join('; ') }) };
}

/** The reply as `{ methods, reason? }` (see `methodsAnswerOf`), or null when it holds no `{"methods": [...]}`. */
export function methodsReplyOf(reply) {
  const { methods, reason } = methodsAnswerOf(reply);
  return methods ? { methods, ...(reason && { reason }) } : null;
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

const isText = (value, max, min = 1) => {
  const text = collapsed(value);
  return text.length >= min && text.length <= max;
};
const isTextList = (value, { min, max, chars }) => Array.isArray(value) && value.length >= min && value.length <= max && value.every((item) => isText(item, chars));
const isRanCommand = (value) => isObject(value) && typeof value.cmd === 'string' && value.cmd.trim() !== ''
  && value.cmd.length <= LIMITS.commandChars && RECORD_REF.test(value.ref);

function geneProblemOf(gene) {
  if (!isObject(gene)) return 'method.gene';
  return (!isText(gene.title, LIMITS.title) && 'method.gene.title')
    || (!isTextList(gene.signals, LIMITS.signals) && 'method.gene.signals')
    || (!isText(gene.summary, LIMITS.summary.max, LIMITS.summary.min) && 'method.gene.summary')
    || (!isTextList(gene.strategy, LIMITS.strategy) && 'method.gene.strategy')
    || (!isText(gene.validation, LIMITS.validation) && 'method.gene.validation')
    || (!isTextList(gene.avoid, LIMITS.avoid) && 'method.gene.avoid')
    || (isOverRecallBudget(gene) && 'method.gene.strategy')
    || null;
}

function capsuleProblemOf(capsule) {
  if (!isObject(capsule)) return 'method.capsule';
  return (!isText(capsule.case, LIMITS.case.max, LIMITS.case.min) && 'method.capsule.case')
    || ((!Array.isArray(capsule.commands) || capsule.commands.length > LIMITS.commands || !capsule.commands.every(isRanCommand)) && 'method.capsule.commands')
    || ((capsule.check !== null && !isRanCommand(capsule.check)) && 'method.capsule.check')
    || ((!Array.isArray(capsule.refs) || capsule.refs.length > LIMITS.refs || !capsule.refs.every((ref) => RECORD_REF.test(ref))) && 'method.capsule.refs')
    || null;
}

const ranIn = (texts) => (command) => isRanCommand(command) && isVerbatim(command.cmd, texts);

/** The capsule keeping only what ran in `record`: a command not copied from one record line, or not citing a line as `R<n>`, goes; such a check becomes null. */
function withRanCommands(capsule, record) {
  if (!isObject(capsule)) return capsule;
  const ran = ranIn(record.map((line) => line.text));
  return {
    ...capsule,
    commands: Array.isArray(capsule.commands) ? capsule.commands.filter(ran).slice(0, LIMITS.commands) : capsule.commands,
    check: ran(capsule.check) ? capsule.check : null,
  };
}

/**
 * What becomes of `method`, drawn from `record`, before it is sent: `{ status: 'sendable', method }`, its capsule
 * keeping only the commands and check that ran in the record; or `rejected`, `{ reason: 'ir_invalid', field }`, for a
 * shape the Proxy would refuse too.
 */
export function sendableOf(method, record) {
  const kept = { ...method, capsule: withRanCommands(method.capsule, record) };
  const field = geneProblemOf(kept.gene) || capsuleProblemOf(kept.capsule);
  return field ? { status: 'rejected', reason: 'ir_invalid', field } : { status: 'sendable', method: kept };
}
