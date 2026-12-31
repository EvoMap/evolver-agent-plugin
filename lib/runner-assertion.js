// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { containsSecret, diagnosticText } from './redact.js';
import { checkCommandOf } from './checks.js';
import { isVerificationCommand, verificationExitOf, verificationFailureOf } from './verification.js';

export const DIAGNOSTIC_MAX_CHARS = 400;
export const DIAGNOSTICS_OMITTED = '[check diagnostics omitted: output budget]';

const RAW = 'AssertionError: EV1 ';
const COMPACT = 'AssertionError: EV1# ';
const HEX = /^[a-f0-9]{64}$/u;
const encoder = new TextEncoder();

const plain = text => String(text ?? '').replace(/\x1b\[[0-9;]*m/g, '');
const hasBehaviorMarker = text => /\bEVC(?:\d|#|\s*\[)/iu.test(plain(text));
export const hasRunnerMarker = text => hasBehaviorMarker(text) || /\bEV\d+(?:#|\s*\[)|\bEV[a-z]+#|AssertionError:\s*EV(?:\d|#|[a-z]*\s*\[\s*(?:"|null\b))/iu.test(plain(text));
const masked = text => /\*{3}|\bredacted\b/iu.test(plain(text));

// Check attribution before reducing the shell line to the command a verifier could rerun.
// A pipeline's exit and a host's generic "failed" flag cannot identify which check failed.
function verifiedRunnerCommandOf(check) {
  const { command, exit } = check;
  if (check.running || check.kind === 'command' || hasRunnerMarker(command) || !isVerificationCommand(command)) return '';
  const code = verificationExitOf(command, exit);
  if (!Number.isInteger(code) || check.failed === (code === 0) || masked(command) || containsSecret(command)) return '';
  const verifier = checkCommandOf(command);
  return verifier && isVerificationCommand(verifier) && verifier === diagnosticText(verifier) ? verifier : '';
}

export function failedRunnerCommandOf(check) {
  return check.exit === 0 ? '' : verifiedRunnerCommandOf(check);
}

function parseLine(line) {
  const compact = line.startsWith(COMPACT);
  if (!compact && !line.startsWith(RAW)) return null;
  if (line.length > 2048 || encoder.encode(line).length > 2048) return null;
  const json = line.slice(compact ? COMPACT.length : RAW.length);
  let fields;
  try { fields = JSON.parse(json); } catch { return null; }
  if (!Array.isArray(fields) || fields.length !== 4 || JSON.stringify(fields) !== json
    || fields.some(s => typeof s !== 'string' || !s.trim() || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(s) || containsSecret(s))) return null;
  const [runner, subject, expected, actual] = fields;
  if (!['unittest', 'pytest', 'node'].includes(runner) || expected === actual || subject !== diagnosticText(subject)) return null;
  if (compact && (!HEX.test(expected) || !HEX.test(actual))) return null;
  const normalized = compact ? line : COMPACT + JSON.stringify([runner, subject, sha256(expected), sha256(actual)]);
  return normalized.length <= DIAGNOSTIC_MAX_CHARS ? { line: normalized, subject } : null;
}

function conflicts(rows) {
  let failures = 0, headings = 0;
  // A unittest footer can restate one inner runner's single failed test.
  let footer = false;
  const single = rows.some(row => /^Ran 1 test in \S+$/u.test(row.trim()))
    && rows.some(row => /^FAIL: \S/u.test(row.trim()));
  for (const raw of rows) {
    const row = plain(raw).trim();
    if (hasRunnerMarker(row) || /^(?:E\s+)?\w*(?:Error|Exception):/u.test(row)) return true;
    if (/^(?:OK\b|PASS(?:ED)?\b|SUCCESS\b|test result: ok\b|(?:exit code:|process exited with code)\s*0\b)/iu.test(row)) return true;
    if (/\b0 (?:failed|failures?)\b|\bfail(?:ed|ures?)?\s*[:= ]\s*0\b/iu.test(row)) return true;
    if (/\b\d+ passed\b/iu.test(row) && !/\b[1-9]\d* (?:failed|errors?)\b/iu.test(row)) return true;
    if (/^(?:FAIL(?:ED)?|ERROR|not ok|✖|✕|●|--- FAIL)(?:[:\s]|$)/u.test(row) && !/^FAILED \(/u.test(row)) headings++;
    if (single && row === 'FAILED (failures=1)' && failures === 1 && !footer) {
      footer = true;
      continue;
    }
    const counts = row.matchAll(/\b(\d+)\s+(?:failed|failures?|errors?)\b|\b(?:fail(?:ed|ures?)?|errors?)\s*[:= ]\s*(\d+)\b/giu);
    for (const [, before, after] of counts) failures += Number(before ?? after);
    if (failures > 1 || headings > 1) return true;
  }
  return false;
}

// undefined leaves ordinary diagnostics alone. A malformed observation poisons the entire check,
// even when the conflicting row would fall outside the retained tail.
function assertionOf(output) {
  const text = String(output ?? '');
  if (!hasRunnerMarker(text)) return undefined;
  if (text.includes(DIAGNOSTICS_OMITTED) || masked(text) || containsSecret(text)) return null;
  const rows = text.split(/\r?\n/u);
  const index = rows.findIndex(hasRunnerMarker);
  const assertion = parseLine(rows[index]);
  if (!assertion) return null;
  rows[index] = '';
  if (conflicts(rows)) return null;
  rows[index] = assertion.line;
  return { ...assertion, normalized: rows.join('\n') };
}

const digest = value => typeof value === 'string' && HEX.test(value);

// A contrast has unique, ordered observations, including a passing control.
// Bind its focus to the entire compact assertion, never just its subject.
function validBehavior(tuple, assertion) {
  if (!Array.isArray(tuple) || tuple.length !== 3) return false;
  const [family, focus, rows] = tuple;
  if (!digest(family) || focus !== (assertion ? sha256(assertion.line) : null)
    || !Array.isArray(rows) || rows.length < 2 || rows.length > 12) return false;
  let previous = '';
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 3) return false;
    const [axis, context, fault] = row;
    if (!digest(axis) || !digest(context) || axis + context <= previous
      || (fault !== null && (!assertion || !digest(fault)))) return false;
    previous = axis + context;
  }
  return rows.some(row => row[2] === focus) && rows.some(row => row[2] === null);
}

// Quiet pytest may omit its totals. If present they must account for every
// sampled case exactly once. Consume a corroborated failing summary here so a
// saved compact assertion is still readable under the single-failure EV1 rule.
function checkedTotals(text, tuple) {
  const cases = tuple?.[2];
  if (!Array.isArray(cases) || cases.length < 2 || cases.length > 12) return null;
  const failed = cases.filter(row => row?.[2] !== null).length;
  const lines = text.split(/\r?\n/u);
  if (failed && !lines.some(line => /^AssertionError: EV1#? \["pytest",/u.test(line))) return text;
  let summary;
  for (const [index, raw] of lines.entries()) {
    const line = plain(raw).trim();
    if (hasRunnerMarker(line)) continue;
    const counts = /^(?:=+ )?(?:([1-9]\d*) failed, )?([1-9]\d*) passed(?: in \d+(?:\.\d+)?s)?(?: =+)?$/u.exec(line);
    if (counts) {
      if (summary !== undefined || Number(counts[1] ?? 0) !== failed || Number(counts[2]) !== cases.length - failed) return null;
      summary = index;
    } else if (/\b(?:failed|failures?|passed|errors?|traceback|assertionerror|short test summary info)\b/iu.test(line)
      || /^(?:E\s+|>|assert\b|FAIL\b|not ok\b|✖|✕|●|--- FAIL)/iu.test(line)) return null;
  }
  if (summary !== undefined && failed) lines.splice(summary, 1);
  return lines.join('\n');
}

// Split before clipping. Recheck saved tuples on every read. A malformed or
// contradictory marker invalidates the check, including an otherwise usable EV1.
function runnerObservationOf(output, stored) {
  let text = String(output ?? '');
  let behavior = stored;
  if (hasBehaviorMarker(text)) {
    if (stored !== undefined) return null;
    const rows = text.split(/\r?\n/u);
    const [line] = rows.splice(rows.findIndex(hasBehaviorMarker), 1);
    if (!line.startsWith('EVC1 ') || line.length > 4096 || encoder.encode(line).length > 4096) return null;
    try { behavior = JSON.parse(line.slice(5)); } catch { return null; }
    if (JSON.stringify(behavior) !== line.slice(5)) return null;
    text = rows.join('\n');
  }
  if (behavior !== undefined) {
    text = checkedTotals(text, behavior);
    if (text === null) return null;
  }
  const assertion = assertionOf(text);
  if (assertion === null) return null;
  if (behavior !== undefined) {
    if (!validBehavior(behavior, assertion)) return null;
    if (!assertion && (text.includes(DIAGNOSTICS_OMITTED) || masked(text) || containsSecret(text)
      || verificationFailureOf({ text, exit: 0 }) || /^\s*(?:E\s+)?\w*(?:Error|Exception):/mu.test(plain(text))
      || /^\s*(?:exit code:|process exited with code)\s*-?[1-9]\d*\b/imu.test(plain(text)))) return null;
  }
  return { output: text, assertion, behavior };
}

export function runnerAssertionOf(output) {
  const observation = runnerObservationOf(output);
  if (!observation) return null;
  const { assertion, behavior } = observation;
  if (behavior === undefined) return assertion;
  return assertion ?? null;
}

export function observedBehaviorOf(check) {
  if (check.behavior === undefined && !hasBehaviorMarker(check.output)) return undefined;
  const observation = runnerObservationOf(check.output, check.behavior);
  if (!observation || !verifiedRunnerCommandOf(check) || Boolean(observation.assertion) !== (check.exit !== 0)) return null;
  return observation;
}

// Capture is synchronous and browser-compatible. SHA-256 (FIPS 180-4) for the bounded UTF-8 fields above.
const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];
const rotate = (x, n) => (x >>> n) | (x << (32 - n));

function sha256(value) {
  const bytes = encoder.encode(value);
  const padded = new Uint8Array(Math.ceil((bytes.length + 9) / 64) * 64);
  padded.set(bytes);
  padded[bytes.length] = 128;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, bytes.length * 8);
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i++) {
      if (i < 16) w[i] = view.getUint32(offset + 4 * i);
      else {
        const x = w[i - 15], y = w[i - 2];
        w[i] = w[i - 16] + (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3))
          + w[i - 7] + (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
      }
      const t = h + (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
      const u = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      [a, b, c, d, e, f, g, h] = [(t + u) >>> 0, a, b, c, (d + t) >>> 0, e, f, g];
    }
    [a, b, c, d, e, f, g, h].forEach((word, i) => { state[i] += word; });
  }
  return Array.from(state, word => word.toString(16).padStart(8, '0')).join('');
}
