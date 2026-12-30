// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { withoutSecrets } from './redact.js';

const MAX_QUERY_CHARS = 512;
const MAX_ERROR_LINES = 6;
const ERROR_LINE_MAX_CHARS = 160;
const MAX_FAILING_TESTS = 4;
const MAX_FILES = 6;
const MAX_CHANGED_IDENTIFIERS = 12;
const MAX_IDENTIFIERS_PER_EDIT = 20;

const ANSI = /\x1b\[[0-9;]*m/g;
const ERROR_LINE = /(Error|Exception|assert|FAIL|panic:|undefined:|cannot use|expected|E {3})/i;
const FAILING_TEST = /(?:FAIL(?:ED)?:?\s+|--- FAIL: |✕ |● )([\w./:[\]<>-]{4,120})/g;
const ABSOLUTE_PATH = /(?<![\w.])(?:\/[\w.@-]+)+\/([\w.@-]+)/g;
const WINDOWS_PATH = /(?:\b[A-Za-z]:[\\/]|\\\\)[^\r\n<>:"|?*]*[\\/]/g;
const URL = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi;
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

const diagnosticText = output => withoutSecrets(String(output ?? '').replace(ANSI, '')).replace(URL, '[url]').replace(WINDOWS_PATH, '').replace(ABSOLUTE_PATH, '$1');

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
 * @param {{ output: string, paths?: string[], identifiers?: string[] }} input
 */
export function stuckQueryOf({ output, paths = [], identifiers = [] }) {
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
