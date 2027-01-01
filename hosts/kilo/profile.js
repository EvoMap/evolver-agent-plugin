// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { EVENTS } from '../../lib/agent/events.js';
import { defineProfile } from '../../lib/agent/profile.js';
import { turnRecordOf } from '../../lib/turn/record.js';

export default defineProfile({
  name: 'kilo',
  label: 'Kilo Code',
  channel: 'plugin',
  persistDistillationInProxy: false,
  events: { prompt: EVENTS.PROMPT, terminal: EVENTS.TURN_END },
  payload: {
    sessionId: (payload) => payload.sessionID,
    turnId: (payload) => payload.turnID,
    prompt: (payload) => payload.prompt ?? '',
    projectDir: (payload) => payload.directory,
    isIgnored: () => false,
    model: () => null,
  },
  reply: {
    context: (strategy) => ({ strategy }),
    notice: () => ({}),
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
    answer: (payload) => payload.answer ?? '',
    discardUndeliveredRecall: (payload) => !payload.delivered,
  },
  commands: {
    scriptAnswer: ({ text, agentGene }) => agentGene
      ? `${agentGene.prompt}\n\nDraft reference: ${agentGene.writtenFor}\nPass the response JSON on stdin to evolver-distill --post with that reference.`
      : text,
  },
});
