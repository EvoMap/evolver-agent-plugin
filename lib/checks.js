// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { isVerificationCommand, withoutHeredocBodies } from './verification.js';

const CHECK_KINDS = [
  ['typecheck', /\btsc\b|\btype-?check\b|\bmypy\b|\bcargo\s+check\b|\bgo\s+vet\b/],
  ['lint', /\blint\b|\beslint\b|\bruff\b|\bclippy\b|\bvalidate\b/],
  ['test', /\btest\b|\bjest\b|\bvitest\b|\bmocha\b|\bpytest\b|\bunittest\b|\brspec\b|\bphpunit\b/],
];

export function checkKindOf(command) {
  return CHECK_KINDS.find(([, pattern]) => pattern.test(command))?.[0] ?? 'build';
}

const OUTPUT_PIPE = /\s*(?<!\|)\|\s*(?:tail|head|grep|tee|cat|less|more|sed|awk|wc|sort|uniq|cut|tr)\b[^|&;]*/g;
const STREAM_REDIRECT = /\s+\d*>&?\s*(?:\d|\S+)/g;

export function checkIdentityOf(command) {
  return String(command).replace(OUTPUT_PIPE, '').replace(STREAM_REDIRECT, '').replace(/\s+/g, ' ').trim();
}

const CD_ONLY = /^cd\s+\S+$/;

const commandSeparatorAt = (text, index) => {
  const ch = text[index];
  if (ch === ';' || ch === '\n') return 1;
  return (ch === '&' || ch === '|') && text[index + 1] === ch ? 2 : 0;
};
const pipeAt = (text, index) => (text[index] === '|' ? 1 : 0);

// The parts of a shell line between the separators `separatorAt` finds outside quotes; a quoted `;` or `|` is an
// argument (`grep -E "ok;|fail"`), not the end of a command.
function partsOutsideQuotes(text, separatorAt) {
  const parts = [];
  let quote = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '\\' && quote !== "'") index += 1;
    else if (quote) quote = ch === quote ? null : quote;
    else if (ch === '"' || ch === "'") quote = ch;
    else {
      const width = separatorAt(text, index);
      if (width === 0) continue;
      parts.push(text.slice(start, index));
      index += width - 1;
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

// A verifier runs only a bare tool it resolves itself: the project's `node_modules/.bin/vitest` is what `npx vitest`
// runs there, and a virtualenv's `bin/python -m pytest` is `python -m pytest` once that environment is active.
const PROJECT_BIN = /^(?:\S*\/)?node_modules\/\.bin\/(?=\S)/;
const PYTHON_PATH = /^\S*\/python3?(?=\s+-m\s+(?:pytest|unittest)(?:\s|$))/;
const bareToolOf = (check) => check.replace(PROJECT_BIN, 'npx ').replace(PYTHON_PATH, 'python');

// A subshell or group around a command (`(cd app && npm test) && git push`) changes nothing a rerun sees; split
// apart, its first part keeps the opening bracket and its last part an unmatched closing one.
const GROUP_OPENING = /^(?:[({]\s*)+/;
const GROUP_CLOSING = /(?:\s*[)}])+$/;
const countOf = (text, ch) => text.split(ch).length - 1;
function withoutGrouping(segment) {
  const opened = segment.replace(GROUP_OPENING, '');
  return countOf(opened, ')') > countOf(opened, '(') ? opened.replace(GROUP_CLOSING, '') : opened;
}

/**
 * The check a shell line ran, as a verifier could run it again: of `cd app; npm i; ./node_modules/.bin/vitest run |
 * tail -20`, the last command between `;`, `&&`, `||` and line breaks that is a check, only its own stage of a pipeline,
 * without redirects, as a bare tool, after the last `cd` before it (`cd app && npx vitest run`).
 */
export function checkCommandOf(command) {
  const segments = partsOutsideQuotes(withoutHeredocBodies(String(command)), commandSeparatorAt).map(withoutGrouping);
  const at = segments.findLastIndex((segment) => isVerificationCommand(segment));
  if (at < 0) return checkIdentityOf(command);
  const cd = segments.slice(0, at).findLast((segment) => CD_ONLY.test(segment));
  const stage = partsOutsideQuotes(segments[at], pipeAt).find((part) => isVerificationCommand(part)) ?? segments[at];
  const check = bareToolOf(checkIdentityOf(stage));
  return cd ? `${cd} && ${check}` : check;
}

// A target names what a run checks: a path, a pytest node id or a test file. Selecting flags narrow a run by name.
const TARGET = /[/:]|\.(?:py|[cm]?[jt]sx?|rs|go|rb|java|kt|php)$/;
const SELECTING_FLAG = /^(?:-k|-m|-t|--grep|--testNamePattern|--filter|--run|-run|--test)(?:=|$)/;

// `python -m pytest` is pytest run as a module; its `-m` is no marker filter.
const PYTHON_MODULE_RUN = /^(?:\S*\/)?python[\d.]*\s+-m\s+/;

function runShapeOf(identity) {
  const tokens = identity.replace(PYTHON_MODULE_RUN, '').split(' ').filter(Boolean);
  const targets = tokens.filter((token) => !token.startsWith('-') && TARGET.test(token));
  const base = tokens.filter((token) => !token.startsWith('-') && !TARGET.test(token));
  return { base: base.join(' '), targets, selects: tokens.some((token) => SELECTING_FLAG.test(token)) };
}

const isWithin = (target, broader) => target === broader || target.startsWith(`${broader}::`) || target.startsWith(`${broader.replace(/\/$/, '')}/`);

/**
 * Whether a passing run of `passing` also ran what `failing` checked: the same runner, and targets that are the same or
 * broader (a whole file over one of its tests, the whole suite over a file), with no name filter of its own.
 */
export function coversCheck(passing, failing) {
  const pass = runShapeOf(checkIdentityOf(passing));
  const fail = runShapeOf(checkIdentityOf(failing));
  if (checkIdentityOf(passing) === checkIdentityOf(failing)) return true;
  if (pass.base !== fail.base || pass.selects) return false;
  if (pass.targets.length === 0) return true;
  return fail.targets.length > 0 && fail.targets.every((target) => pass.targets.some((broader) => isWithin(target, broader)));
}

export function verdictOf(check) {
  if (check?.failed === true) return 'failed';
  if (check?.failed === false) return 'passed';
  return 'unknown';
}

/**
 * How a check ended, as a distill trace row says it: the host's own `exit` code, else `ok`, whether its output said it
 * passed, which no exit code is made up for; null when neither is known.
 */
export function checkOutcomeOf(check) {
  if (Number.isInteger(check?.exit)) return { exit: check.exit };
  const verdict = verdictOf(check);
  return verdict === 'unknown' ? null : { ok: verdict === 'passed' };
}

function failedEarlierThenPassed(checks, last) {
  return checks.slice(0, -1).some((check) => verdictOf(check) === 'failed' && coversCheck(last.command, check.command));
}

export function checkEvidenceOf(checks) {
  const last = checks?.at(-1);
  const verdict = verdictOf(last);
  if (verdict === 'unknown') return undefined;
  const passed = verdict === 'passed';
  return { kind: checkKindOf(last.command), passed, fail_then_pass: passed && failedEarlierThenPassed(checks, last) };
}

// A failed assertion can name a deprecated status as its expectation, while the endpoint returned a different code.
const HTTP_STATUS_ASSERTION = /\bexpected[ \t]+status(?:[ \t]+code)?[ \t:=]+[1-5]\d{2}\b(?:[ \t]+(?:not[ \t]+found|gone))?[ \t,]+(?:but[ \t]+)?(?:got|received)[ \t:=]+(?:status(?:[ \t]+code)?[ \t:=]+|http\/[\d.]+[ \t]+)?([1-5]\d{2})\b/gi;

const STALE_SIGNALS = [
  ['http_404_410', /\bHTTP\/[\d.]+\s+(?:404|410)\b|\b(?:404\s+Not\s+Found|410\s+Gone)\b|\bstatus(?:\s+code)?[\s:=]+(?:404|410)\b/i],
  ['unknown_flag', /\b(?:unknown|unrecognized|unsupported)\s+(?:flag|option|subcommand|arguments?)\b|\bno\s+such\s+option\b|\bflag\s+provided\s+but\s+not\s+defined\b|\berror:\s+unknown\s+option\b/i],
  ['missing_export', /\b(?:ERR_PACKAGE_PATH_NOT_EXPORTED|has\s+no\s+exported\s+member|does\s+not\s+provide\s+an\s+export\s+named|ImportError:\s+cannot\s+import\s+name)\b/],
  ['missing_target_path', /\b(?:ENOENT:\s+no\s+such\s+file\s+or\s+directory|can't\s+open\s+file\b[^\n]*\[Errno\s+2\]|cannot\s+find\s+path\b[^\n]*because\s+it\s+does\s+not\s+exist)\b/i],
];

const KNOWN_STALE_SIGNALS = new Set(STALE_SIGNALS.map(([kind]) => kind));

export function staleSignalOf(check) {
  if (verdictOf(check) !== 'failed') return null;
  if (typeof check?.stale_signal === 'string' && KNOWN_STALE_SIGNALS.has(check.stale_signal)) return check.stale_signal;
  const output = typeof check?.output === 'string' ? check.output : '';
  if (!output) return null;
  return STALE_SIGNALS.find(([kind, pattern]) => {
    const observed = kind === 'http_404_410' ? output.replace(HTTP_STATUS_ASSERTION, 'status $1') : output;
    return pattern.test(observed);
  })?.[0] ?? null;
}

