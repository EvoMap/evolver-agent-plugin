// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { EVENTS } from '../../lib/agent/events.js';
import { defineProfile } from '../../lib/agent/profile.js';
import { turnRecordOf } from '../../lib/turn/record.js';

export default defineProfile({
  name: 'pi',
  label: 'Pi',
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
    // Enable the range's route fence. Pi confirms the binding in its terminal payload.
    modelOf: () => null,
  },
  commands: { parse: (payload) => payload.command ? { name: payload.command, args: payload.args } : null },
  stateDir(env) {
    const agentDir = env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
    if (!isAbsolute(agentDir)) throw new Error('Pi requires an absolute PI_CODING_AGENT_DIR for Evolver state');
    return join(agentDir, 'evolver-plugin');
  },
});
