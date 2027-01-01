// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { withLock, writeState } from './store/file-lock.js';

const KEYS = ['recall', 'autoDistill', 'autoPublish', 'distillFallbackModels'];
// A switch that sends work to the network opens only on a clear yes.
const ON_VALUES = new Set(['on', '1', 'true', 'yes']);
const MAX_FALLBACK_MODELS = 8;
const MODEL_ID = /^[^\s\u0000-\u001F\u007F,]{1,128}$/;
const isModelList = (value) => Array.isArray(value) && value.length <= MAX_FALLBACK_MODELS && value.every((id) => typeof id === 'string' && MODEL_ID.test(id));
function checked(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.entries(value).some(([key, setting]) => !KEYS.includes(key)
    || (key === 'distillFallbackModels' ? !isModelList(setting) : typeof setting !== 'boolean'))) throw new Error('Plugin settings must contain only boolean recall, autoDistill and autoPublish fields, and an optional distillFallbackModels list of model ids.');
  return value;
}

// EVOLVER_DISTILL_FALLBACK_MODELS is a comma-separated list; ids that are not model ids are left out.
const modelsOf = (list) => [...new Set(list)].filter((id) => typeof id === 'string' && MODEL_ID.test(id)).slice(0, MAX_FALLBACK_MODELS);

function readSaved(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('Invalid settings file');
    return checked(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

const INVALID = 'Plugin settings are invalid or unreadable; recall and automatic distillation are paused. Repair the settings file before changing preferences.';

/** Persistent host preferences survive native hook environments which strip inherited variables. */
export function settingsOf(env, file, { orcaConsent = false, fallbackModels = [] } = {}) {
  const enabled = (flag, saved) => {
    if (orcaConsent) return saved === true && (flag === undefined || ON_VALUES.has(String(flag).trim().toLowerCase()));
    return flag === undefined ? saved ?? true : flag !== 'off';
  };
  // Fallback models for a distillation whose model the upstream refuses; absent (not an empty list) when there are none.
  const fallbacksOf = saved => modelsOf(env.EVOLVER_DISTILL_FALLBACK_MODELS === undefined ? saved.distillFallbackModels ?? fallbackModels : String(env.EVOLVER_DISTILL_FALLBACK_MODELS).split(',').map(id => id.trim()));
  const effective = saved => ({
    recall: enabled(env.EVOLVER_RECALL, saved.recall),
    autoDistill: enabled(env.EVOLVER_AUTO_DISTILL, saved.autoDistill),
    // Off unless the person turns it on: a background distillation's drafts then go to the Hub for review on their own.
    // The environment reads like the other switches: unset defers to the file, `off` (or `0`, `false`) turns it off, and
    // `on` (or `1`, `true`) turns it on; any other value is no decision and leaves it off.
    autoPublish: env.EVOLVER_AUTO_PUBLISH === undefined ? saved.autoPublish ?? false : ON_VALUES.has(String(env.EVOLVER_AUTO_PUBLISH).trim().toLowerCase()),
    ...(fallbacksOf(saved).length > 0 && { distillFallbackModels: fallbacksOf(saved) }),
  });
  if (!file) return effective({});
  let saved = {}, error;
  try { saved = readSaved(file); } catch { error = INVALID; }
  const settings = {
    ...(error ? { recall: false, autoDistill: false, autoPublish: false } : effective(saved)),
    ...(orcaConsent && { orcaConsent: true }),
    file, error,
  };
  settings.configure = async patch => {
    if (error) throw new Error(error);
    checked(patch);
    const written = await withLock(`${file}.lock`, async () => {
      let current;
      try { current = readSaved(file); } catch { throw new Error(INVALID); }
      const next = { ...current, ...patch };
      writeState(file, next);
      delete settings.distillFallbackModels;
      Object.assign(settings, effective(next));
    });
    if (!written) throw new Error('Another preference update is running; retry the command.');
  };
  return settings;
}

function mayExist(file) {
  try { lstatSync(file); return true; }
  catch (error) { return error.code !== 'ENOENT'; }
}

/** Keep Orca's opt-in policy when a hook strips its environment or the person resets their choices. */
export function orcaSettingsOf(env, agent, stateDir, fallbackModels) {
  const file = join(stateDir, agent + '-orca-settings.json');
  const marker = join(stateDir, agent + '-orca-managed');
  if (!env.ORCA_WORKSPACE_ID && !mayExist(marker) && !mayExist(file)) return null;
  return settingsOf(env, file, { orcaConsent: true, fallbackModels });
}
