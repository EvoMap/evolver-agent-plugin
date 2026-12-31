// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { jsonIn } from './model-json.js';
import { geneTextsOf, projectTermsIn } from './project-terms.js';
import { withoutSecrets } from '../redact.js';
import { STEP_MAX_TOKENS, tokensOf } from '../token-budget.js';

// The model's answer read as key methods. Only what a method cannot do without is checked here: the parts the Proxy
// compiles into a Gene, enough strategy lines for recall to inject it, no more than recall can inject, and a case
// citing only commands the record ran. Whether a method is good enough is the Proxy's call.

// localRecall.ts injects only a Gene of MIN_STRATEGY_STEPS (4) lines; the Proxy appends one `Validate:` line.
const MIN_STRATEGY_STEPS = 3;
// localRecall.ts drops a strategy past RECALL_STRATEGY_BUDGET_CHARS, counting each line up to STEP_MAX_CHARS.
const RECALL_STRATEGY_BUDGET_CHARS = 4000;
const RECALL_LINE_MAX_CHARS = 400;
const RECORD_REF = /^R\d+$/;
const REQUIRED_GENE = ['title', 'signals', 'summary', 'strategy', 'validation'];
const REWRITE_ANSWER_MAX_CHARS = 4000;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isMissing = (value) => value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);
const listOf = (value) => (typeof value === 'string' ? [value] : value);
const collapsed = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');

const quoteText = (text) => withoutSecrets(collapsed(text.normalize('NFKC'))).replace(/[\s↵\x60"'“”‘’*]/gu, '').toLowerCase();

function copiesEvidence(texts, failures) {
  if (!Array.isArray(failures) || !failures.length) return false;
  const fields = texts.map(quoteText);
  return failures.some(item => {
    const cited = typeof item?.quote === 'string' && quoteText(item.quote);
    return cited && fields.some(value => value === cited || (cited.length >= 8 && value.includes(cited)));
  });
}

/** Outcomes log the title even on rejection. Keep local diagnostics out of that log too. */
export function methodTitleOf(method) {
  const title = collapsed(method?.gene?.title);
  return copiesEvidence([title], method?.capsule?.failures) ? '' : title;
}

// Models re-type commands with other whitespace runs, quoting and markdown emphasis, and the record writes a line break
// as ↵; none of that makes a command less verbatim. Word boundaries stay, so `ls` is not found in `false`.
const comparable = (text) => ` ${String(text).replace(/[`"'“”‘’*]/gu, '').replace(/[\s↵]+/gu, ' ').trim().toLowerCase()} `;

/** Whether `command` is copied, as whole words, from the text of one of `lines`; one spliced across lines is not. */
export function isVerbatim(command, lines) {
  const wanted = comparable(command);
  return wanted.trim().length > 0 && lines.some((line) => comparable(line.text).includes(wanted));
}

const RAN_KINDS = new Set(['command', 'check']);
// The check becomes the Gene's declared validation, so only a line the host judged as a check can vouch for it.
const CHECK_KINDS = new Set(['check']);

function normalizedGene(gene) {
  if (!isObject(gene)) return gene;
  return {
    ...gene,
    ...(!isMissing(gene.signals) && { signals: listOf(gene.signals) }),
    ...(!isMissing(gene.strategy) && { strategy: listOf(gene.strategy) }),
    avoid: isMissing(gene.avoid) ? [] : listOf(gene.avoid),
  };
}

function normalizedCapsule(capsule) {
  if (!isObject(capsule)) return capsule;
  return {
    ...capsule,
    commands: Array.isArray(capsule.commands) ? capsule.commands : [],
    check: capsule.check ?? null,
    refs: Array.isArray(capsule.refs) ? capsule.refs.filter((ref) => RECORD_REF.test(ref)) : [],
  };
}

/** `method` with a lone step, signal or move to avoid as a list, the optional parts given their empty default, and refs that cite no record line left out. */
export const normalizedMethod = (method) => ({ ...method, gene: normalizedGene(method.gene), capsule: normalizedCapsule(method.capsule) });

/** Count the conditions and explanations the Proxy injects alongside the steps and check. */
const guardLinesOf = (gene) => [
  ...(Array.isArray(gene.preconditions) ? gene.preconditions : []).map((when) => `Condition: ${collapsed(when)}`),
  ...gene.avoid.map((move, i) => `Avoid: ${collapsed(move)}` + (gene.failure_reasons?.[i] ? ` Reason: ${collapsed(gene.failure_reasons[i])}` : '')),
];
const injectedChars = (lines) => lines.reduce((total, line) => total + Math.min(String(line).trim().length, RECALL_LINE_MAX_CHARS), 0);

function recallProblem(gene) {
  const complete = isObject(gene) && Array.isArray(gene.strategy) && Array.isArray(gene.avoid) && typeof gene.validation === 'string';
  if (!complete) return null;
  const guards = guardLinesOf(gene);
  if ((gene.preconditions || gene.failure_reasons) && guards.some((line) => tokensOf(line) > STEP_MAX_TOKENS)) {
    return `exceeds ${STEP_MAX_TOKENS} tokens per condition or avoid with reason; shorten it`;
  }
  return injectedChars([...gene.strategy, ...guards, `Validate: ${gene.validation}`]) > RECALL_STRATEGY_BUDGET_CHARS
    ? `has a strategy, avoid and validation over ${RECALL_STRATEGY_BUDGET_CHARS} characters together, so recall could never inject it; write fewer, shorter steps`
    : null;
}

function missingFieldsOf({ gene, capsule }) {
  const missing = isObject(gene) ? REQUIRED_GENE.filter((field) => isMissing(gene[field])).map((field) => `gene.${field}`) : ['gene'];
  if (!isObject(capsule)) return [...missing, 'capsule'];
  return isMissing(capsule.case) ? [...missing, 'capsule.case'] : missing;
}

const termsProblemOf = (index, named) => `methods[${index}] names this project's ${named.map((term) => `"${term}"`).join(', ')} in its Gene; generalize them there or keep them in the Capsule`;

function methodProblemOf(method, index, terms) {
  const missing = missingFieldsOf(method);
  if (missing.length > 0) return `methods[${index}] has no ${missing.map((field) => `"${field}"`).join(', ')}`;
  const problem = recallProblem(method.gene);
  if (problem) return `methods[${index}] ${problem}`;
  const named = projectTermsIn(method.gene, terms);
  return named.length > 0 ? termsProblemOf(index, named) : null;
}

/**
 * The model's answer as `{ methods, reason? }`, each method normalized (see `normalizedMethod`), with `problem`
 * saying what the model must fix: no JSON object, no `methods` list (then there are no methods), a method that leaves
 * a required field unsaid, one whose strategy recall could never inject, or one whose Gene names one of `terms`.
 */
export function methodsAnswerOf(reply, { terms = [] } = {}) {
  const value = jsonIn(reply);
  if (!value) return { problem: 'it holds no JSON object' };
  if (!Array.isArray(value.methods)) return { problem: 'its JSON object has no "methods" list' };
  const methods = value.methods.filter(isObject).map(normalizedMethod);
  const reason = typeof value.reason === 'string' ? value.reason.trim() : '';
  const unsaid = methods.map((method, index) => methodProblemOf(method, index, terms)).filter(Boolean);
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

const isText = (value) => collapsed(value).length > 0;
const isTextList = (value, min = 1) => Array.isArray(value) && value.length >= min && value.every(isText);
const isRanCommand = (value) => isObject(value) && isText(value.cmd) && RECORD_REF.test(value.ref);

function geneProblemOf(gene) {
  if (!isObject(gene)) return 'method.gene';
  return (!isText(gene.title) && 'method.gene.title')
    || (!isTextList(gene.signals) && 'method.gene.signals')
    || (!isText(gene.summary) && 'method.gene.summary')
    || (!isTextList(gene.strategy, MIN_STRATEGY_STEPS) && 'method.gene.strategy')
    || (!isText(gene.validation) && 'method.gene.validation')
    || (!isTextList(gene.avoid, 0) && 'method.gene.avoid')
    || (gene.preconditions !== undefined && !isTextList(gene.preconditions, 0) && 'method.gene.preconditions')
    || (gene.failure_reasons !== undefined && !isTextList(gene.failure_reasons, 0) && 'method.gene.failure_reasons')
    || (recallProblem(gene) && 'method.gene.strategy')
    || null;
}

function capsuleProblemOf(capsule) {
  if (!isObject(capsule)) return 'method.capsule';
  return (!isText(capsule.case) && 'method.capsule.case')
    || ((!Array.isArray(capsule.commands) || !capsule.commands.every(isRanCommand)) && 'method.capsule.commands')
    || ((capsule.check !== null && !isRanCommand(capsule.check)) && 'method.capsule.check')
    || ((!Array.isArray(capsule.refs) || !capsule.refs.every((ref) => RECORD_REF.test(ref))) && 'method.capsule.refs')
    || null;
}

const isLineOf = (record) => (ref) => RECORD_REF.test(ref) && Number(ref.slice(1)) >= 1 && Number(ref.slice(1)) <= record.length;

function failureProblemOf({ gene, capsule }, record) {
  if (gene.preconditions === undefined && gene.failure_reasons === undefined && capsule.failures === undefined) return null;
  const failures = capsule.failures === undefined ? [] : capsule.failures;
  if (!Array.isArray(failures) || failures.length > 3 || failures.length !== gene.avoid.length
    || failures.length !== (gene.failure_reasons?.length ?? 0)) return 'method.capsule.failures';
  const valid = failures.every((item) => {
    if (!isObject(item) || typeof item.ref !== 'string' || !isLineOf(record)(item.ref) || !isText(item.quote)) return false;
    let at = Number(item.ref.slice(1)) - 1;
    const line = record[at];
    if (item.ref !== `R${at + 1}` || line.text !== item.quote) return false;
    if (line.kind === 'correction') return true;
    if (line.kind !== 'output') return false;
    while (record[at]?.kind === 'output') at--;
    const run = record[at];
    return RAN_KINDS.has(run?.kind) && (run.failed === true || (Number.isInteger(run.exit) && run.exit !== 0));
  });
  if (!valid) return 'method.capsule.failures';
  return copiesEvidence(geneTextsOf(gene), failures) ? 'method.gene' : null;
}

/**
 * The capsule keeping only what ran in `record`: a command not copied from one command or check line (the check: from
 * a check line), or not citing one of the record's lines as `R<n>`, goes, and such a check becomes null; a ref to a line the record does not have goes too.
 */
function withRanCommands(capsule, record) {
  if (!isObject(capsule)) return capsule;
  const isLine = isLineOf(record);
  const ranIn = (kinds) => {
    const lines = record.filter((line) => kinds.has(line.kind));
    return (command) => isRanCommand(command) && isLine(command.ref) && isVerbatim(command.cmd, lines);
  };
  const ran = ranIn(RAN_KINDS);
  return {
    ...capsule,
    commands: Array.isArray(capsule.commands) ? capsule.commands.filter(ran) : capsule.commands,
    check: ranIn(CHECK_KINDS)(capsule.check) ? capsule.check : null,
    refs: Array.isArray(capsule.refs) ? capsule.refs.filter((ref) => !RECORD_REF.test(ref) || isLine(ref)) : capsule.refs,
  };
}

/**
 * What becomes of `method`, drawn from `record`, before it is sent: `{ status: 'sendable', method }`, its capsule
 * keeping only the commands and check that ran in the record and refs to its lines; or `rejected`, `{ reason: 'ir_invalid', field }`, for a
 * method the Proxy could not compile or recall could not inject, `{ reason: 'project_terms', terms }` for one whose Gene names some of `terms`.
 */
export function sendableOf(method, record, terms = []) {
  const kept = { ...method, capsule: withRanCommands(method.capsule, record) };
  const field = geneProblemOf(kept.gene) || capsuleProblemOf(kept.capsule) || failureProblemOf(kept, record);
  if (field) return { status: 'rejected', reason: 'ir_invalid', field };
  const named = projectTermsIn(kept.gene, terms);
  return named.length > 0 ? { status: 'rejected', reason: 'project_terms', terms: named } : { status: 'sendable', method: kept };
}
