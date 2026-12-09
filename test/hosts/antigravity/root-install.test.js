import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import profile from '../../../hosts/antigravity/profile.js';

// Antigravity can install the repository itself (`agy plugin install <git url>`): it reads `.antigravity-plugin/plugin.json`
// and `hooks.json` at the root, where no other host looks. The root registration runs the same entry as the packed
// folder's, by a relative path from the plugin folder Antigravity runs a hook in, with no shell syntax, so `cmd /c` on
// Windows runs it as `sh -c` does elsewhere.

const root = fileURLToPath(new URL('../../../', import.meta.url));
const NAME = 'evolver-plugin';
const read = (file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const rootHooks = read('hooks.json')[NAME];
const packedHooks = read('hosts/antigravity/dist/hooks.json')[NAME];
const handlersOf = (hooks) => Object.entries(hooks).flatMap(([event, groups]) =>
  groups.flatMap((group) => (group.hooks ?? [group]).map((handler) => ({ event, matcher: group.matcher, ...handler }))));

// Fields Antigravity reads from a plugin manifest; it drops any other top-level field without a word.
const MANIFEST_FIELDS = new Set(['name', 'displayName', 'description', 'logo', 'suggestedPrompts', 'version', 'author', 'homepage', 'repository', 'disabled']);

test('the root manifest names the plugin as the packed one does, with only fields Antigravity reads', () => {
  const manifest = read('.antigravity-plugin/plugin.json');
  const packed = read('hosts/antigravity/dist/plugin.json');
  assert.equal(manifest.name, NAME);
  assert.equal(manifest.name, packed.name);
  assert.equal(manifest.description, packed.description);
  assert.deepEqual(Object.keys(manifest).filter((field) => !MANIFEST_FIELDS.has(field)), []);
  assert.deepEqual(Object.keys(manifest.author).filter((field) => !['name', 'url'].includes(field)), []);
  assert.ok(existsSync(join(root, manifest.logo)), manifest.logo);
});

test('the root registration holds the packed one\'s events, matchers and timeouts, each a plain relative node command', () => {
  assert.deepEqual(Object.keys(read('hooks.json')), [NAME]);
  const ofRoot = handlersOf(rootHooks);
  const ofPacked = handlersOf(packedHooks);
  assert.deepEqual(ofRoot.map(({ event, matcher, timeout }) => [event, matcher, timeout]), ofPacked.map(({ event, matcher, timeout }) => [event, matcher, timeout]));
  for (const { event, command } of ofRoot) {
    assert.ok(profile.events[event], event);
    assert.equal(command, `node bin/hook.mjs antigravity ${event}`);
    assert.doesNotMatch(command, /[$;&|<>`'"\\]/, `${event}: nothing a shell or cmd /c reads differently`);
  }
});

test('a root hook command runs the plugin\'s own entry from the plugin folder Antigravity runs it in', () => {
  const { command } = handlersOf(rootHooks).find(({ event }) => event === 'PreInvocation');
  const located = spawnSync('/bin/sh', ['-c', command.replace(/^node /, 'node -e "process.stdout.write(require(\'node:path\').resolve(process.argv[1]))" ')], { cwd: root, encoding: 'utf8' });
  assert.equal(located.stdout, join(root, 'bin', 'hook.mjs'));
  assert.ok(existsSync(join(root, 'bin', 'hook.mjs')));
});

test('the root holds nothing another host or Antigravity itself would load beyond the manifest and the registration', () => {
  const rootEntries = new Set(readdirSync(root));
  for (const entry of ['plugin.json', 'gemini-extension.json', 'mcp_config.json', 'skills', 'agents', 'rules', 'commands', 'hooks', '.gemini-plugin']) {
    assert.equal(rootEntries.has(entry), false, entry);
  }
  assert.equal(existsSync(join(root, '.agents', 'hooks.json')), false, 'a workspace hooks.json would run while Antigravity edits this repository');
});
