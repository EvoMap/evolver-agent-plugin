// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

const APP_BOOT_MANIFEST = '@deepseek-ai/dsh-app-boot/package.json';

function realPathOf(file) {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
}

/**
 * The dsh version of the process that loaded the plugin, or null when its entry is not a dsh one. A plugin's own
 * folder cannot resolve dsh's packages, but the entry dsh started from can: `dsh` links to the CLI's lib/bin.js, the
 * desktop app starts its host from inside app.asar; both carry the app-boot dsh checks `engines.dsh` against.
 */
export function dshRuntimeVersion(entry = process.argv[1]) {
  if (typeof entry !== 'string' || !entry) return null;
  try {
    const manifest = createRequire(realPathOf(entry)).resolve(APP_BOOT_MANIFEST);
    const { version } = JSON.parse(readFileSync(manifest, 'utf8'));
    return typeof version === 'string' && version ? version : null;
  } catch {
    return null;
  }
}
