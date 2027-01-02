// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { runCli, unknown } from './cli.mjs';
import { listCodexHooks } from './codex-hooks.mjs';

const PLUGIN = 'evolver-plugin';
const AWAITS_TRUST = new Set(['untrusted', 'modified']);

function listingOf(stdout) {
  try {
    const listing = JSON.parse(stdout);
    return Array.isArray(listing) ? listing : null;
  } catch {
    return null;
  }
}

function pluginStateOf(entries) {
  if (entries.length === 0) return { state: 'missing' };
  const { root, version, isEnabled, isTrusted = true } = entries.find((entry) => entry.isEnabled) ?? entries[0];
  const reported = version ? { version } : {};
  return isEnabled ? { state: 'installed', root, isTrusted, ...reported } : { state: 'disabled', ...reported };
}

const listedBy = (cli, entryOf) => async (options) => {
  const ran = await runCli(cli, ['plugin', 'list', '--json'], options);
  if (!ran.ok) return ran;
  const listing = listingOf(ran.stdout);
  if (!listing) return unknown(`${cli} answered with something other than a plugin list.`);
  return pluginStateOf(listing.map(entryOf).filter(({ name }) => name === PLUGIN));
};

const nameOf = (id) => String(id ?? '').split('@')[0];

async function listedByCodexHooks(options) {
  const listed = await listCodexHooks(options);
  if (!listed.ok) return listed;
  const hooks = listed.hooks.filter(({ pluginId }) => nameOf(pluginId) === PLUGIN);
  if (hooks.length === 0) return { state: 'missing' };
  const active = hooks.find(({ enabled, pluginId }) => enabled && pluginId === `${PLUGIN}@evomap`) ??
    hooks.find(({ enabled }) => enabled);
  if (!active) return { state: 'disabled' };
  if (typeof active.sourcePath !== 'string' || !active.sourcePath) return unknown('codex listed an enabled Evolver hook without its source path.');
  const root = dirname(dirname(active.sourcePath));
  const activeHooks = hooks.filter(({ pluginId, sourcePath }) =>
    pluginId === active.pluginId && typeof sourcePath === 'string' && dirname(dirname(sourcePath)) === root);
  // Draft commands can run even when the hook that recalls strategies is turned off.
  return {
    state: 'installed',
    root,
    isTrusted: !activeHooks.some(({ trustStatus }) => AWAITS_TRUST.has(trustStatus)),
    promptHookEnabled: activeHooks.some(({ enabled, eventName }) => enabled && eventName === 'userPromptSubmit'),
  };
}

// Grok clones the whole repository for a marketplace plugin in a subfolder, and lists the clone as the plugin's path.
function grokRootOf(path) {
  if (!path) return path;
  const packed = join(path, 'dist', 'grok');
  return existsSync(packed) ? packed : path;
}

const FINDERS = Object.freeze({
  'claude-code': listedBy('claude', ({ id, version, enabled, installPath }) => ({ name: nameOf(id), version, isEnabled: enabled, root: installPath })),
  codex: listedByCodexHooks,
  grok: listedBy('grok', ({ name, version, path }) => ({ name, version, isEnabled: true, root: grokRootOf(path) })),
  antigravity: listedBy('agy', ({ name, version, enabled, path }) => ({ name, version, isEnabled: enabled, root: path })),
});

/**
 * Where an agent keeps evolver-plugin: `{ state: 'installed', root, isTrusted, promptHookEnabled?, version? }`, or `{ state }` with
 * `absent`, `missing`, `disabled` or `unknown`.
 */
export async function installedPluginOf(agent, options) {
  const { ok: _ok, ...found } = await FINDERS[agent](options);
  return found;
}
