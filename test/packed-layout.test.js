import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { recallStrategy as withLexicon } from '../lib/recall.js';
import { pack, packedHosts, packSpecOf } from '../scripts/pack.mjs';

// Folder checks used by installers (evolver-cli pluginBundle.ts/pluginInspection.ts for its hosts,
// and scripts/install-kimi.mjs for Kimi; this does not imply external CLI support for Kimi):
// the folder names its host in .evolver-packed, its manifest names this plugin, its version and this repository,
// and its entry files sit where the host and the installer look for them.
const CONTRACT = {
  'claude-code': { manifest: '.claude-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'hooks/register.ts', 'bin/relay.mjs', 'bin/command.mjs'] },
  codex: { manifest: '.codex-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs', 'bin/command.mjs'] },
  copilot: { manifest: 'plugin.json', name: 'evolver-plugin', entries: ['extension.mjs', 'hosts/copilot/dist/adapter.js', 'bin/command.mjs'] },
  grok: { manifest: '.grok-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs', 'bin/command.mjs'] },
  gemini: { manifest: 'gemini-extension.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs', 'hosts/gemini/profile.js'] },
  qoder: { manifest: '.qoder-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs'] },
  kimi: { manifest: 'kimi.plugin.json', name: 'evolver-plugin', entries: ['bin/hook.mjs', 'bin/worker.mjs', 'bin/command.mjs'] },
  minimax: { manifest: '.minimax-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs'] },
    zcode: { manifest: '.zcode-plugin/plugin.json', name: 'evolver-plugin', entries: ['hooks/hooks.json', 'bin/hook.mjs', 'bin/worker.mjs', 'bin/command.mjs'] },
  antigravity: { manifest: 'plugin.json', name: 'evolver-plugin', entries: ['hooks.json', 'bin/hook.mjs', 'bin/command.mjs'] },
  opencode: { manifest: 'package.json', name: '@evomap/evolver-opencode', entries: ['server.mjs', 'tui.mjs'], npm: true },
  dsh: { manifest: 'package.json', name: '@evomap/dsh-evolver', entries: ['plugin.mjs'], npm: true },
  stepcode: { manifest: 'package.json', name: '@evomap/stepcode-evolver', entries: ['plugin.mjs'], npm: true },
  cline: { manifest: 'package.json', name: 'evolver-plugin', entries: ['evolver.js'] },
};
const REPOSITORY = /^(?:git\+)?https:\/\/github\.com\/EvoMap\/evolver-agent-plugin(?:\.git)?$/i;

const repositoryOf = (manifest) => (typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url);
const isShipped = (files, path) => files.some((entry) => path === entry || path.startsWith(entry.endsWith('/') ? entry : `${entry}/`));

test('every packed host is in a local installer contract, and every host in it is packed', () => {
  assert.deepEqual(packedHosts().filter((host) => host !== 'workbuddy').sort(), Object.keys(CONTRACT).sort());
});

test('the packed ZCode Desktop marketplace installs the plugin at the bundle root', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'evolver-zcode-marketplace-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  pack('zcode', out, { version: '9.8.7' });
  const catalog = JSON.parse(readFileSync(join(out, 'marketplace.json'), 'utf8'));
  const [plugin] = catalog.plugins;
  assert.equal(catalog.name, 'evolver-zcode-local');
  assert.equal(plugin.source, './');
  const manifest = JSON.parse(readFileSync(join(out, plugin.source, '.zcode-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, plugin.name);
  assert.equal(plugin.version, '9.8.7');
  assert.equal(manifest.version, plugin.version);
});

test('packed recall still delivers the fallback on repeated lookups with a missing lexicon', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'evolver-recall-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  pack('codex', folder, { version: '9.8.7' });
  rmSync(join(folder, 'lib/recall-lexicon.js'));
  const { recallStrategy } = await import(pathToFileURL(join(folder, 'lib/recall.js')));
  const asset = {
    asset_id: 'drawer', short_title: 'Prevent wooden drawer friction',
    summary: 'Correct drawer alignment and reduce friction on wooden runners.',
    signals_match: ['drawer alignment', 'wooden runners', 'drawer friction'],
    strategy: ['Remove the drawer.', 'Inspect runner alignment.', 'Realign loose runners.', 'Wax wooden contact points.'],
  };
  const proxy = async (_, path) => ({ ok: true, data: path === '/asset/fetch' ? { assets: [asset] } : {} });
  const task = 'The lines shown below a movie lag further behind the dialogue as playback continues.';
  const pick = async (run) => (await run(proxy, task, { context: { trigger: 'turn_start', task } })).ids;
  assert.deepEqual(await pick(withLexicon), []);
  assert.deepEqual(await pick(recallStrategy), [asset.asset_id]);
  assert.deepEqual(await pick(recallStrategy), [asset.asset_id]);
});

for (const [host, contract] of Object.entries(CONTRACT)) {
  test(`${host}: the packed folder passes its installer layout checks`, (t) => {
    const out = mkdtempSync(join(tmpdir(), `evolver-layout-${host}-`));
    t.after(() => rmSync(out, { recursive: true, force: true }));
    const folder = join(out, host);
    pack(host, folder, { version: '9.8.7' });
    assert.equal(readFileSync(join(folder, '.evolver-packed'), 'utf8').trim(), host);
    const manifest = JSON.parse(readFileSync(join(folder, contract.manifest), 'utf8'));
    assert.equal(manifest.name, contract.name);
    assert.equal(manifest.version, '9.8.7');
    assert.match(repositoryOf(manifest) ?? '', REPOSITORY);
    for (const entry of contract.entries) assert.ok(existsSync(join(folder, entry)), `${entry} at the folder root`);
    if (host === 'gemini') {
      const { hooks } = JSON.parse(readFileSync(join(folder, 'hooks/hooks.json'), 'utf8'));
      assert.deepEqual(Object.keys(hooks).sort(), ['BeforeAgent', 'BeforeModel', 'SessionEnd', 'SessionStart']);
      for (const [event, [{ hooks: [hook] }]] of Object.entries(hooks)) {
        assert.equal(hook.env.EVOLVER_GEMINI_HOOK, '${extensionPath}${/}bin${/}hook.mjs');
        assert.ok(hook.command.endsWith(` gemini ${event}`));
      }
    }
    const lexicon = 'lib/recall-lexicon.js';
    if (existsSync(join(folder, 'lib/recall-related.js'))) {
      assert.ok(existsSync(join(folder, lexicon)));
      if (contract.npm) assert.ok(isShipped(manifest.files, lexicon));
    }
    if (!contract.npm) return;
    for (const path of [...contract.entries, '.evolver-packed']) assert.ok(isShipped(manifest.files, path), `${path} is in files, so a package manager installs it`);
    assert.ok(Object.values(manifest.exports ?? {}).every((target) => !target.startsWith('./hosts/')), 'exports name the root entries');
    assert.ok(Object.keys(packSpecOf(host).root).some((target) => target === contract.entries[0]));
  });
}
