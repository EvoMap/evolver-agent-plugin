// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { runEvolverCommand } from './evolver-command.mjs';
import { installedPluginOf } from './installed-plugin.mjs';

const ACTIONS = new Set(['publish', 'discard']);
const FIND_TIMEOUT_MS = 20_000;
const ACTION_TIMEOUT_MS = 90_000;

const firstLineOf = (text) => text.split('\n')[0];

/** Publishes or discards one draft through the agent's own plugin: `{ ok, text }`. */
export async function actOnDraft({ agent, action, id, revision }, { env = process.env } = {}) {
  if (!ACTIONS.has(action)) throw new Error(`Unknown draft action "${action}".`);
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) return { ok: false, text: 'Refresh drafts and review the current version before confirming.' };
  const { state, root } = await installedPluginOf(agent, { env, timeoutMs: FIND_TIMEOUT_MS });
  if (state !== 'installed') return { ok: false, text: `evolver-plugin cannot take this now (${state}).` };
  const { answer, state: failure, reason } = await runEvolverCommand({ agent, root }, ['evolver-drafts', `${action}-exact`, id, revision], { env, timeoutMs: ACTION_TIMEOUT_MS });
  if (answer) return { ok: answer.ok, text: firstLineOf(answer.text) };
  if (failure === 'outdated') return { ok: false, text: 'Update evolver-plugin for this agent first.' };
  return { ok: false, text: `Evolver did not confirm this (${reason.replace(/\.$/, '')}). See whether the draft is still listed before you try again.` };
}
