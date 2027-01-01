// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { EVENTS } from '../../lib/agent/events.js';
import { defineProfile } from '../../lib/agent/profile.js';
import { withoutSecrets } from '../../lib/redact.js';
import { turnRecordOf } from '../../lib/turn/record.js';

const empty = () => ({});

export default defineProfile({
  name: 'commandcode',
  label: 'Command Code',
  channel: 'plugin',
  events: { prompt: EVENTS.PROMPT, terminal: EVENTS.TURN_END },
  payload: {
    sessionId: ({ sessionId }) => sessionId,
    turnId: ({ turnId }) => turnId,
    prompt: ({ prompt }) => prompt ?? '',
    projectDir: ({ cwd }) => cwd,
    model: () => null,
    isIgnored: () => false,
  },
  reply: {
    context: (strategy) => ({ strategy }),
    empty, notice: empty, command: empty, turnEnd: empty, lifetime: 'call',
  },
  evidence: {
    toolNote: () => null,
    editedFiles: () => [],
    turnRecord: ({ notes }) => notes ? turnRecordOf(notes) : null,
  },
  turnEnd: {
    reason: ({ reason }) => reason,
    answer: ({ answer }) => withoutSecrets(answer ?? ''),
    discardUndeliveredRecall: ({ delivered }) => !delivered,
  },
  commands: { parse: () => null },
});
