// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { distillModelsIn } from '../distill/model-settings.js';
import { desktopHomeOf } from './engine/desktop.js';

/**
 * Evolver's own settings file as text, '' when it cannot be read: `~/.evolver/settings.json`, or, where the Desktop
 * engine runs (`desktopPaths`), the file its environment names.
 */
export function evolverSettingsText(env, desktopPaths = false) {
  const home = desktopPaths ? desktopHomeOf(env) : env.HOME || env.USERPROFILE || homedir();
  const file = desktopPaths && env.EVOLVER_PROXY_SETTINGS_FILE?.trim();
  const directory = desktopPaths && env.EVOLVER_SETTINGS_DIR?.trim();
  try {
    return readFileSync(file ? resolve(home, file) : join(directory ? resolve(home, directory) : join(home, '.evolver'), 'settings.json'), 'utf8');
  } catch {
    return '';
  }
}

/**
 * Reads, each time it is asked, the models Evolver's settings name for `agent`'s distillation (see
 * lib/distill/model-settings.js); null when the file names none or cannot be read, `{ error }` when it names them wrongly.
 */
export function distillModelsReaderOf(env, agent, { desktopPaths = () => false } = {}) {
  return () => {
    try {
      const text = evolverSettingsText(env, desktopPaths());
      return text ? distillModelsIn(JSON.parse(text), agent) : null;
    } catch {
      return null;
    }
  };
}
