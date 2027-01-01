import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { profileNamed } from '../../lib/agent/registry.js';
import { AGENT_NAMES } from '../../orca/src/agent-names.mjs';
import { importsOf } from '../../scripts/imports.mjs';
import { packSpecOf } from '../../scripts/pack.mjs';

const folder = fileURLToPath(new URL('../../orca', import.meta.url));
const src = join(folder, 'src');
const PROVIDED = /^(?:node:|orca(?:\/|$))/;
const resolves = (path) => ['', '.ts', '.tsx'].some((extension) => existsSync(path + extension));

test('Orca installs only orca/, so nothing in it reaches outside', () => {
  const problems = [];
  for (const name of readdirSync(src)) {
    const file = join(src, name);
    for (const { specifier } of importsOf(readFileSync(file, 'utf8'))) {
      if (PROVIDED.test(specifier)) continue;
      const target = join(dirname(file), specifier);
      const isInside = specifier.startsWith('.') && !relative(folder, target).startsWith('..');
      if (!isInside || !resolves(target)) problems.push(`${name} imports ${specifier}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('the panel names each agent as its host does, and asks only plugins that ship the command script', async () => {
  for (const { id, label } of AGENT_NAMES) {
    const profile = await profileNamed(id);
    assert.equal(profile?.label, label);
    assert.equal(profile?.managedInOrca, true, id);
    assert.ok(packSpecOf(id).entries.includes('bin/command.mjs'), id);
  }
});
