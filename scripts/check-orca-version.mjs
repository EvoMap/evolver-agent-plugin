#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const MANIFEST = 'orca/orca-plugin.json';
const release = process.argv[2];

if (!release) {
  console.error('Usage: node scripts/check-orca-version.mjs <ref of the last release>');
  process.exit(2);
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const versionIn = (manifest) => JSON.parse(manifest).version;

const isListed = git('ls-tree', '--name-only', release, MANIFEST) !== '';
const isChanged = git('diff', '--name-only', release, '--', 'orca') !== '';

if (isListed && isChanged) {
  const version = versionIn(readFileSync(MANIFEST, 'utf8'));
  if (version === versionIn(git('show', `${release}:${MANIFEST}`))) {
    console.error(`orca/ changed since ${release}, but its version is still ${version}. Orca's catalog refuses new bytes under a listed version: raise "version" in ${MANIFEST}.`);
    process.exit(1);
  }
}
