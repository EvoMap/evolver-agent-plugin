// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { EVENTS } from '../../lib/agent/events.js';
import { defineProfile } from '../../lib/agent/profile.js';
import { turnRecordOf } from '../../lib/turn/record.js';

export default defineProfile({
  name: 'omp',
  label: 'Oh My Pi',
  channel: 'plugin',
  model: { kind: 'sdk' },
  persistDistillationInProxy: false,
  events: {
    session_start: EVENTS.SESSION_START, prompt: EVENTS.PROMPT,
    terminal: EVENTS.TURN_END, session_end: EVENTS.SESSION_END, command: EVENTS.COMMAND,
  },
  payload: {
    sessionId: (payload) => payload.sessionId,
    turnId: (payload) => payload.turnId,
    prompt: (payload) => payload.prompt,
    projectDir: (payload) => payload.cwd,
    isIgnored: (payload) => typeof payload.cwd !== 'string' || !isAbsolute(payload.cwd),
    model: (payload) => payload.model ?? null,
  },
  reply: {
    context: (strategy) => ({ strategy }),
    notice: (notice) => ({ notice }),
    empty: () => ({}),
    command: (result) => result,
    turnEnd: () => ({}),
    lifetime: 'turn',
  },
  evidence: {
    toolNote: () => null,
    editedFiles: () => [],
    turnRecord: (payload) => turnRecordOf(payload.notes, { pairShellCalls: true }),
  },
  turnEnd: {
    reason: (payload) => payload.reason,
    answer: (payload) => payload.answer,
    modelOf: () => null,
    discardUndeliveredRecall: (payload) => payload.discardUndeliveredRecall,
  },
  commands: { parse: (payload) => payload.command ? { name: payload.command, args: payload.args } : null },
  stateDir(env) {
    const dir = env.PI_CODING_AGENT_DIR || join(env.PI_CONFIG_DIR || join(env.HOME || env.USERPROFILE || homedir(), '.omp'), 'agent');
    if (!isAbsolute(dir)) throw new Error('Oh My Pi requires an absolute agent directory for Evolver state');
    return join(dir, 'evolver-plugin');
  },
});
