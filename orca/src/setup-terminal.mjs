// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AGENT_NAMES } from './agent-names.mjs';
import { homeOf } from './cli.mjs';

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

/** Opens a terminal in the focused workspace that runs one setup step of an agent, where the person sees it run. */
export async function openSetupTerminal(orca, { agent, step, reviewedData }, { env = process.env } = {}) {
  const { label } = AGENT_NAMES.find(({ id }) => id === agent);
  const command = Object.hasOwn(COMMANDS[agent], step) ? COMMANDS[agent][step] : undefined;
  if (!command) throw new Error(`${label} has no "${step}" step.`);
  if (step !== 'trust' && reviewedData !== true) return { opened: false, reason: 'consent_required' };
  const focused = await orca.host.call('workspace.readContext');
  if (!focused?.workspaceId) return { opened: false, reason: 'no_workspace' };
  const { workspaces } = await orca.host.call('workspace.list');
  const workspace = workspaces.find(({ id }) => id === focused.workspaceId);
  if (!workspace) return { opened: false, reason: 'workspace_unverified' };
  if (workspace.hostId !== null && workspace.hostId !== 'local') return { opened: false, reason: 'not_local' };
  if (step !== 'trust') {
    // Keep the installation marker even if the user later resets their choices.
    // Write it before an installer can load hooks.
    const dir = join(homeOf(env), '.evolver', 'state');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(join(dir, agent + '-orca-managed'), '', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  await orca.host.call('terminal.create', { workspaceId: focused.workspaceId, title: `Evolver · ${label}`, command });
  return { opened: true };
}
