// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

import { withoutSecrets } from '../lib/redact.js';
import { endTree } from '../lib/runtime/process/spawn.js';

const MODEL_TIMEOUT_MS = 300_000;

// The model runs in a process group of its own, so a timeout ends whatever the shell started, not the shell alone. That
// group no longer gets the terminal's Ctrl-C, so a stop of this run ends it too.
const models = new Set();
let stopped = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    stopped = true;
    for (const child of models) endTree(child.pid);
  });
}

export const isStopped = () => stopped;

function printedOf(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

// `claude -p` exits 0 on a refused or rate-limited request and says so only in `is_error`; its text is no answer.
function answerTextOf(stdout, command) {
  const printed = printedOf(stdout);
  if (printed?.is_error === true) throw new Error(`${withoutSecrets(command)} answered an error: ${withoutSecrets(String(printed.result ?? '')).slice(0, 200)}`);
  return typeof printed?.result === 'string' ? printed.result : stdout;
}

/**
 * The answer of a model `command` that reads the prompt on stdin and prints the answer, or `{ "result": "<answer>" }`
 * as `claude -p --output-format json` does. The command runs headless, so the plugin's own hooks leave it alone, and
 * outside any project, so no project instructions reach it.
 */
export function modelAnswer(command, prompt) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, cwd: tmpdir(), detached: process.platform !== 'win32', env: { ...process.env, EVOLVER_HEADLESS: '1' }, stdio: ['pipe', 'pipe', 'inherit'] });
    models.add(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      endTree(child.pid);
    }, MODEL_TIMEOUT_MS);
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      models.delete(child);
      clearTimeout(timer);
      if (code === 0 && !timedOut) {
        try {
          return resolve(answerTextOf(stdout, command));
        } catch (error) {
          return reject(error);
        }
      }
      return reject(new Error(`${withoutSecrets(command)} ${timedOut ? `timed out after ${MODEL_TIMEOUT_MS / 1000} s` : `exited ${code}`}`));
    });
    child.stdin.end(prompt);
  });
}
