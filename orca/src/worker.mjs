// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { agentOverview } from './agent-overview.mjs';
import { actOnDraft } from './draft-action.mjs';
import { openSetupTerminal } from './setup-terminal.mjs';

export default function activate(orca) {
  orca.panels.handle('agent.overview', ({ agent }) => agentOverview(agent));
  orca.panels.handle('agent.setup', (input) => openSetupTerminal(orca, input));
  orca.panels.handle('draft.act', (input) => actOnDraft(input));
}
