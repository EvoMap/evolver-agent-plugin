// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { runCli } from './cli.mjs';

function answerOf(stdout) {
  try {
    const answer = JSON.parse(stdout);
    return typeof answer?.ok === 'boolean' && typeof answer.text === 'string' ? answer : null;
  } catch {
    return null;
  }
}

/**
 * Runs one command of the plugin installed at `root`: `{ answer }`, or `{ state: 'outdated' }` for a plugin that
 * cannot answer a program yet, or `{ state: 'unknown', reason }`.
 */
export async function runEvolverCommand({ agent, root }, command, options) {
  const script = join(root, 'bin', 'command.mjs');
  if (!existsSync(script)) return { state: 'outdated' };
  const ran = await runCli('node', [script, agent, '--json', ...command], options);
  if (ran.state === 'absent') return { state: 'unknown', reason: 'Node.js 22.13 or newer is not on the PATH.' };
  if (!ran.ok) return { state: ran.state, reason: ran.reason };
  const answer = answerOf(ran.stdout);
  return answer ? { answer } : { state: 'outdated' };
}
