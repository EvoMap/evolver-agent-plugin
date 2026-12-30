// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { diagnosticText } from './redact.js';
import { hasRunnerMarker, runnerAssertionOf } from './runner-assertion.js';
import { checkOutputOf, DIAGNOSTICS_OMITTED, OUTPUT_TAIL_MAX_BYTES, TYPED_DIAGNOSTIC } from './turn/record.js';

const MAX_QUERY_CHARS = 512;
const MAX_ERROR_LINES = 6;
const ERROR_LINE_MAX_CHARS = 160;
const MAX_FAILING_TESTS = 4;
const MAX_FILES = 6;
const MAX_CHANGED_IDENTIFIERS = 12;
const MAX_IDENTIFIERS_PER_EDIT = 20;

const ERROR_LINE = /(Error|Exception|assert|FAIL|panic:|undefined:|cannot use|expected|E {3})/i;
const FAILING_TEST = /(?:FAIL(?:ED)?:?\s+|--- FAIL: |✕ |● )([\w./:[\]<>-]{4,120})/g;
const IDENTIFIER = /\b[A-Za-z_][A-Za-z0-9_]{3,}\b/g;
const KEYWORDS = new Set([
  'null', 'true', 'false', 'None', 'True', 'False', 'self', 'this', 'super', 'return', 'const', 'function', 'async', 'await',
  'import', 'export', 'from', 'class', 'struct', 'func', 'pass', 'elif', 'else', 'while', 'yield', 'void', 'static', 'public',
  'private', 'string', 'number', 'boolean', 'undefined', 'with', 'type', 'interface', 'package', 'defer', 'range', 'lambda',
]);

const LANGUAGES = {
  '.go': 'Go', '.py': 'Python', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript',
  '.mjs': 'JavaScript', '.java': 'Java', '.rs': 'Rust', '.rb': 'Ruby', '.cs': 'C#', '.php': 'PHP', '.kt': 'Kotlin', '.swift': 'Swift',
};

const distinct = (items) => [...new Set(items)];

function baseName(path) {
  return String(path).split(/[\\/]/).pop() ?? '';
}

function languageOf(path) {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? LANGUAGES[name.slice(dot)] : undefined;
}

/** The programming languages of the files a turn touched, by extension. */
export function languagesOf(paths) {
  return distinct((paths ?? []).map(languageOf).filter(Boolean)).sort();
}

/** Identifiers an edit's new text has and its old text lacked, language keywords left out. */
export function identifiersAddedBy(before, after) {
  const known = new Set(String(before ?? '').match(IDENTIFIER) ?? []);
  const added = (String(after ?? '').match(IDENTIFIER) ?? []).filter((word) => !known.has(word) && !KEYWORDS.has(word));
  return distinct(added).slice(0, MAX_IDENTIFIERS_PER_EDIT);
}

function mostFrequent(words, limit) {
  const counts = new Map();
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
  return [...counts].sort((left, right) => right[1] - left[1]).slice(0, limit).map(([word]) => word);
}

function errorLinesOf(output) {
  const lines = output.split('\n').map(line => line.trim());
  const errors = lines.filter(line => line.length > 8 && ERROR_LINE.test(line) && !/^(?:#|ℹ)\s+(?:fail|cancelled)\s+\d+\b/.test(line));
  if (!errors.length) {
    const title = lines.find(line => /^(?:✖ |not ok \d+\b)/i.test(line) && !/#\s*(?:TODO|SKIP)\b/i.test(line));
    if (title) errors.push('Test run ' + title.replace(/\s+\(\d+(?:\.\d+)?ms\)$/, ''));
  }
  return distinct(errors.map(line => line.slice(0, ERROR_LINE_MAX_CHARS))).slice(0, MAX_ERROR_LINES);
}

function failingTestsOf(output) {
  return distinct([...output.matchAll(FAILING_TEST)].map((match) => match[1])).slice(0, MAX_FAILING_TESTS);
}

export { diagnosticText };

const ASSERTION_LABEL = /^\S.{0,78}?\s[—–]\s\S/u;

/** A bounded redacted companion to the preview for the local-only failed check route. */
export function failureOutputOf(output) {
  const assertion = runnerAssertionOf(output);
  if (assertion !== undefined) return assertion?.line ?? null;
  const kept = checkOutputOf(output);
  if (kept.includes(DIAGNOSTICS_OMITTED)) return null;
  const excerpt = diagnosticText(kept).trim();
  if (Buffer.byteLength(excerpt) > OUTPUT_TAIL_MAX_BYTES) return null;
  return excerpt.split('\n').some(row => TYPED_DIAGNOSTIC.test(row.trim())) ? excerpt : '';
}

/** Expose relevant complete statements to the reviewer within the existing diagnostic budget. */
export function failureReviewDiagnosticOf(summary, output) {
  if (hasRunnerMarker(summary) || hasRunnerMarker(output)) return runnerAssertionOf(output)?.line === summary ? summary : '';
  if (!output) return summary;
  const rows = output.split('\n').map(row => row.trim());
  const headline = rows.findIndex(row => TYPED_DIAGNOSTIC.test(row) && summary.includes(row.slice(0, ERROR_LINE_MAX_CHARS)));
  if (headline < 0) return summary;
  const grouped = rows.slice(0, headline).some(row => /^FAIL(?:ED)?:\s+\S.*\([^()]+\)$/u.test(row))
    && rows.slice(0, headline).includes('Traceback (most recent call last):');
  const end = grouped ? rows.findIndex((row, index) => index > headline && /^-{5,}$/u.test(row)
    && /^Ran \d+ \S/u.test(rows[index + 1] ?? '')) : -1;
  const pytest = /^E[ \t]{2,}([A-Za-z]\w*(?:Error|Exception)):/u.exec(rows[headline]);
  const pytestEnd = pytest ? rows.findIndex((row, index) => index > headline && row && !/^E[ \t]{2,}/u.test(row)) : -1;
  const pytestLocation = /^.+:\d+:\s+([A-Za-z]\w*(?:Error|Exception))$/u.exec(rows[pytestEnd] ?? '');
  const extra = distinct(rows.filter((row, index) => row && !summary.includes(row)
    && (TYPED_DIAGNOSTIC.test(row) || ASSERTION_LABEL.test(row)
      || (index > headline && (index < end || (pytestLocation?.[1] === pytest?.[1] && index < pytestEnd))))));
  const selected = [];
  let available = MAX_QUERY_CHARS - 80;
  for (const row of extra) {
    if (row.length >= available) continue;
    selected.push(row);
    available -= row.length + 1;
  }
  if (!selected.length) return summary;
  return [summary.slice(0, 80 + available), ...selected].join('\n');
}

// A second lookup in one failing streak needs both progress and a new subject. A filename, count, quoted
// value or elapsed time is not a new diagnostic. These are query signals, never evidence that a repair passed.
function failureSubject(output, query) {
  const lines = diagnosticText(output).split('\n').map(line => line.trim());
  const headers = lines.filter(line => /^(?:E[ \t]+)?[A-Za-z]\w*(?:Error|Exception):\s*\S/.test(line));
  const counts = lines.map(line => /^(?:Tests\s+)?(\d+) (passed|failed)(?:[,;]| +\|) +(\d+) (passed|failed)(?: \(\d+\))?$/.exec(line)).filter(Boolean);
  if (headers.length !== 1 || counts.length !== 1 || headers[0].length >= ERROR_LINE_MAX_CHARS || !query?.includes(headers[0])) return;
  const [, left, a, right, b] = counts[0];
  const total = Number(left) + Number(right);
  const failed = Number(a === 'failed' ? left : right);
  if (a === b || !Number.isSafeInteger(total) || !failed) return;
  const message = headers[0].slice(headers[0].indexOf(':') + 1).trim().replace(/^\S.{0,78}?\s[—–]\s/u, '');
  const terms = message.normalize('NFKC').toLowerCase().replace(/"[^"]*"|'[^']*'|\S+[./\\]\S*/gu, ' ').match(/[\p{L}\p{N}_]+/gu) ?? [];
  const words = new Set(terms.filter(word => word.length >= 3 && !/\p{N}/u.test(word)));
  if (words.size >= 4) return { words, total, failed };
}

export function changedFailure(previous, priorQuery, current, query) {
  const before = failureSubject(previous, priorQuery);
  const after = failureSubject(current, query);
  return before && after && before.total === after.total && after.failed < before.failed
    && [...after.words].filter(word => !before.words.has(word)).length >= 2;
}

/**
 * What the agent is stuck on, from what a failed check printed and what the turn touched: the identifiers its edits
 * introduced, the error lines, the failing tests and the files' base names; '' when the output names no error. Paths
 * are cut to base names and secrets redacted, since the query leaves the machine.
 * @param {{ output: string, paths?: string[], identifiers?: string[], localOnly?: boolean }} input
 */
export function stuckQueryOf({ output, paths = [], identifiers = [], localOnly = false }) {
  if (hasRunnerMarker(output)) return localOnly === true ? runnerAssertionOf(output)?.line ?? '' : '';
  const text = diagnosticText(output);
  const errors = errorLinesOf(text);
  if (errors.length === 0) return '';
  const files = distinct(paths.map(baseName).filter(Boolean)).slice(-MAX_FILES);
  const changed = mostFrequent(identifiers, MAX_CHANGED_IDENTIFIERS);
  const tests = failingTestsOf(text);
  return [
    changed.length > 0 ? `changed: ${changed.join(', ')}` : '',
    errors.join('; '),
    tests.length > 0 ? `failing: ${tests.join(', ')}` : '',
    files.length > 0 ? `files: ${files.join(', ')}` : '',
  ].filter(Boolean).join(' | ').slice(0, MAX_QUERY_CHARS);
}
