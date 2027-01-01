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
  persistDistillationInProxy: false,
  events: { prompt: EVENTS.PROMPT, terminal: EVENTS.TURN_END, command: EVENTS.COMMAND },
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
    empty, notice: empty, command: (result) => result, turnEnd: empty, lifetime: 'call',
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
  commands: {
    parse: ({ command, args }) => command === 'evolver-distill' ? { name: command, args } : null,
    scriptAnswer: (result) => result.agentGene
      ? ['Let Command Code answer the following prompt in the selected session. Pass its JSON to evolver-distill --post with this reference.',
        result.agentGene.writtenFor, result.agentGene.prompt].join('\n\n')
      : result.text,
  },
});
