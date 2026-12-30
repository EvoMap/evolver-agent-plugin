// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const lastLineOf = (text) => String(text ?? '').trim().split('\n').at(-1).slice(0, 300);

export const unknown = (reason) => ({ ok: false, state: 'unknown', reason });
export const unanswered = (command) => unknown(`${command} did not answer in time.`);
export const homeOf = (env) => env.HOME || homedir();

// A missing working folder fails a start with the same ENOENT as a missing command.
export const notFoundIn = (home) => (existsSync(home) ? { ok: false, state: 'absent' } : unknown(`The home folder ${home} does not exist.`));

/** Runs a CLI from the home folder: `{ ok: true, stdout }`, else `{ ok: false, state: 'absent' | 'unknown', reason? }`. */
export function runCli(command, args, { env, timeoutMs }) {
  const home = homeOf(env);
  const options = { env, cwd: home, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES };
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (!error) return resolve({ ok: true, stdout });
      if (error.code === 'ENOENT') return resolve(notFoundIn(home));
      if (error.killed) return resolve(unanswered(command));
      return resolve(unknown(lastLineOf(stderr) || lastLineOf(stdout) || `${command} failed (${error.code ?? error.signal}).`));
    });
  });
}
