// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AGENT_NAMES } from './agent-names.mjs';
import { runEvolverCommand } from './evolver-command.mjs';
import { installedPluginOf } from './installed-plugin.mjs';

const CHECK_TIMEOUT_MS = 20_000;
const TITLE_MAX_CHARS = 200;
const SUMMARY_MAX_CHARS = 600;
const PACKED_MARK = '.evolver-packed';

const shortened = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function evolverOf(status, drafts) {
  const { running, hub_auth: hubAuth } = status.evolver.proxy;
  return {
    engine: { running, isSignedIn: hubAuth === 'ok' },
    lastDistillation: status.distillation.last,
    publishesByItself: status.settings?.auto_publish === true,
    ...(status.settings?.orca_consent !== true ? { needsPrivacySetup: true } : !status.settings.error && {
      preferences: { recall: status.settings.recall === true, 'auto-distill': status.settings.auto_distill === true },
    }),
    drafts: drafts.map(({ id, title, summary, revision }) => ({
      id, title: shortened(title, TITLE_MAX_CHARS), summary: shortened(summary, SUMMARY_MAX_CHARS),
      ...(typeof revision === 'string' && { revision }),
    })),
  };
}

// Only a packed folder carries the version of the release it came from.
function versionOf(found, root, report) {
  const version = found.version ?? (existsSync(join(root, PACKED_MARK)) ? report.plugin.version : null);
  return version ? { version } : {};
}

/** What the panel shows of one agent: its `state`, and once evolver-plugin answers, what Evolver holds for it. */
export async function agentOverview(agent, { env = process.env, platform = process.platform, timeoutMs = CHECK_TIMEOUT_MS } = {}) {
  if (!AGENT_NAMES.some(({ id }) => id === agent)) throw new Error(`Unknown agent "${agent}".`);
  if (platform === 'win32') return { state: 'unsupported' };
  const options = { env, timeoutMs };
  const { root, isTrusted, promptHookEnabled, ...found } = await installedPluginOf(agent, options);
  if (found.state !== 'installed') return found;
  const [status, drafts] = await Promise.all(['evolver-status', 'evolver-drafts'].map((command) => runEvolverCommand({ agent, root }, [command], options)));
  const unread = [status, drafts].find(({ answer }) => !answer);
  if (unread) return { ...found, ...unread };
  const refused = [status, drafts].find(({ answer }) => !answer.ok);
  if (refused) return { ...found, state: 'unknown', reason: refused.answer.text };
  if (!Array.isArray(drafts.answer.drafts)) return { ...found, state: 'outdated' };
  const report = JSON.parse(status.answer.text);
  const hookState = promptHookEnabled === false ? 'recall-disabled' : 'ready';
  const recallState = report.settings?.recall === false ? 'recall-disabled-by-settings' : hookState;
  return {
    state: isTrusted ? recallState : 'untrusted',
    ...versionOf(found, root, report),
    evolver: evolverOf(report, drafts.answer.drafts),
  };
}
