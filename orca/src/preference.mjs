// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { AGENT_NAMES } from './agent-names.mjs';
import { runEvolverCommand } from './evolver-command.mjs';
import { installedPluginOf } from './installed-plugin.mjs';

/** Records a choice for the installed agent whose runtime applies the Orca policy. */
export async function setPreference({ agent, feature, enabled }, { env = process.env } = {}) {
  if (!AGENT_NAMES.some(({ id }) => id === agent) || !['recall', 'auto-distill'].includes(feature) || typeof enabled !== 'boolean') {
    throw new Error('Choose an agent, a privacy feature and whether to enable it.');
  }
  const options = { env, timeoutMs: 20_000 };
  const { state, root } = await installedPluginOf(agent, options);
  if (state !== 'installed') return { ok: false, text: 'Install or update evolver-plugin for this agent through Orca first.' };
  const { answer, reason } = await runEvolverCommand({ agent, root }, ['evolver-config', 'orca', feature, enabled ? 'on' : 'off'], options);
  return answer ?? { ok: false, text: reason ?? 'Update evolver-plugin for this agent first.' };
}
