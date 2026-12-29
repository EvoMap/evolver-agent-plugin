// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { AGENT_NAMES } from './agent-names.mjs';

const SOURCE = 'EvoMap/evolver-agent-plugin';

const COMMANDS = Object.freeze({
  'claude-code': {
    install: `claude plugin marketplace add ${SOURCE} && claude plugin install evolver-plugin@evolver-agent-plugin`,
    update: 'claude plugin marketplace update evolver-agent-plugin && claude plugin update evolver-plugin@evolver-agent-plugin',
  },
  codex: {
    install: `codex plugin marketplace add ${SOURCE} && codex plugin add evolver-plugin@evomap`,
    update: 'codex plugin marketplace upgrade evomap && codex plugin add evolver-plugin@evomap',
    trust: 'codex',
  },
  grok: {
    install: `grok plugin marketplace add ${SOURCE}; grok plugin install evolver-plugin --trust`,
    update: 'grok plugin update evolver-plugin',
  },
  antigravity: {
    install: `agy plugin install https://github.com/${SOURCE}`,
    update: `agy plugin install https://github.com/${SOURCE}`,
  },
});

async function isOnThisComputer(orca, workspaceId) {
  const { workspaces } = await orca.host.call('workspace.list');
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  return Boolean(workspace) && (workspace.hostId === null || workspace.hostId === 'local');
}

/** Opens a terminal in the focused workspace that runs one setup step of an agent, where the person sees it run. */
export async function openSetupTerminal(orca, { agent, step }) {
  const { label } = AGENT_NAMES.find(({ id }) => id === agent);
  const command = COMMANDS[agent][step];
  if (!command) throw new Error(`${label} has no "${step}" step.`);
  const focused = await orca.host.call('workspace.readContext');
  if (!focused?.workspaceId) return { opened: false, reason: 'no_workspace' };
  if (!await isOnThisComputer(orca, focused.workspaceId)) return { opened: false, reason: 'not_local' };
  await orca.host.call('terminal.create', { workspaceId: focused.workspaceId, title: `Evolver · ${label}`, command });
  return { opened: true };
}
