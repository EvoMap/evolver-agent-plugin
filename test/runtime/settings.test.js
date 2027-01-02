import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { profileNamed } from '../../lib/agent/registry.js';
import { environmentFor, RESIDENT } from '../../lib/runtime/environment.js';
import { settingsOf } from '../../lib/runtime/settings.js';

test('preferences survive a fresh hook with stripped environment and keep explicit environment overrides', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-preferences-'));
  try {
    const file = join(dir, 'settings.json');
    await settingsOf({}, file).configure({ recall: false });
    await settingsOf({}, file).configure({ autoDistill: false });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { recall: false, autoDistill: false });
    assert.equal(settingsOf({}, file).recall, false);
    assert.equal(settingsOf({}, file).autoDistill, false);
    assert.equal(settingsOf({ EVOLVER_RECALL: 'on' }, file).recall, true);
    assert.equal(settingsOf({ EVOLVER_AUTO_DISTILL: 'off' }, file).autoDistill, false);
    assert.deepEqual(settingsOf({ EVOLVER_RECALL: 'off' }), { recall: false, autoDistill: true, autoPublish: false });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Orca preferences gate each automatic feature across running and fresh host processes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'evolver-orca-preferences-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, EVOLVER_RECALL: 'on', EVOLVER_AUTO_DISTILL: 'on' };
  const choices = ({ settings }) => [settings.recall, settings.autoDistill];
  for (const agent of ['claude-code', 'codex', 'grok', 'antigravity']) {
    const profile = await profileNamed(agent);
    const fresh = (env) => environmentFor({ profile, env, lifetime: RESIDENT }).ports;
    const started = fresh(env);
    assert.deepEqual(choices(started), [true, true], agent);
    assert.deepEqual(choices(fresh({ ...env, ORCA_WORKSPACE_ID: 'w1' })), [false, false], agent);
    const folder = profile.stateDir(env);
    mkdirSync(folder, { recursive: true });
    const file = join(folder, agent + '-orca-settings.json');
    writeFileSync(file, '{}');
    assert.deepEqual(choices(started), [false, false], agent);
    await fresh(env).settings.configure({ recall: true });
    assert.deepEqual(choices(started), [true, false], agent);
    assert.deepEqual(choices(fresh({ ...env, EVOLVER_RECALL: 'false' })), [false, false], agent);
    await fresh(env).settings.configure({ recall: false, autoDistill: true });
    assert.deepEqual(choices(started), [false, true], agent);
    await fresh(env).settings.configure({ autoDistill: false });
    assert.deepEqual(choices(fresh({ HOME: home })), [false, false], agent);
    writeFileSync(file, 'corrupt');
    assert.deepEqual(choices(started), [false, false], agent);
  }
});

test('Orca retains the native model fallback without importing permission to send data', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'evolver-orca-native-preferences-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, ORCA_WORKSPACE_ID: 'w1' };
  const profile = await profileNamed('antigravity');
  const file = profile.settingsFile(env);
  const native = { recall: true, autoDistill: true, autoPublish: true, distillFallbackModels: ['native-model'] };
  await settingsOf({}, file).configure(native);

  const { ports } = environmentFor({ profile, env, lifetime: RESIDENT });
  const settings = ports.settings;
  assert.deepEqual([settings.recall, settings.autoDistill, settings.autoPublish], [false, false, false]);
  assert.deepEqual(settings.distillFallbackModels, ['native-model']);
  await settings.configure({ distillFallbackModels: [] });
  assert.equal('distillFallbackModels' in ports.settings, false, 'clearing the Orca fallback does not bring the native one back');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), native);
});

test('corrupt, oversized or wrong-schema settings pause automatic activity and are not silently overwritten', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-bad-preferences-'));
  try {
    const file = join(dir, 'settings.json');
    for (const text of ['not JSON', '{"recall":"false"}', '{"unknown":true}', '[]', ' '.repeat(4097)]) {
      writeFileSync(file, text);
      const settings = settingsOf({ EVOLVER_RECALL: 'on' }, file);
      assert.equal(settings.recall, false);
      assert.equal(settings.autoDistill, false);
      await assert.rejects(settings.configure({ recall: true }), /invalid or unreadable/);
      assert.equal(readFileSync(file, 'utf8'), text);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a held preference lock refuses an update instead of writing without exclusivity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-locked-preferences-'));
  try {
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"autoDistill":false}');
    mkdirSync(`${file}.lock`);
    await assert.rejects(settingsOf({}, file).configure({ recall: false }), /Another preference update/);
    assert.equal(readFileSync(file, 'utf8'), '{"autoDistill":false}');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fallback models for a refused distillation model come from the settings file or the environment, and are absent by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-fallback-models-'));
  try {
    const file = join(dir, 'settings.json');
    assert.equal('distillFallbackModels' in settingsOf({}, file), false, 'no list means the behaviour stays as it was');
    assert.equal('distillFallbackModels' in settingsOf({ EVOLVER_DISTILL_FALLBACK_MODELS: ' , ' }, file), false);
    await settingsOf({}, file).configure({ distillFallbackModels: ['model-a', 'model-b'] });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { distillFallbackModels: ['model-a', 'model-b'] });
    assert.deepEqual(settingsOf({}, file).distillFallbackModels, ['model-a', 'model-b']);
    assert.deepEqual(settingsOf({ EVOLVER_DISTILL_FALLBACK_MODELS: ' env-a , env-b,env-a, bad id ' }, file).distillFallbackModels, ['env-a', 'env-b']);
    assert.deepEqual(settingsOf({ EVOLVER_DISTILL_FALLBACK_MODELS: 'env-a' }).distillFallbackModels, ['env-a']);
    const settings = settingsOf({}, file);
    await settings.configure({ distillFallbackModels: [] });
    assert.equal('distillFallbackModels' in settings, false, 'clearing the list takes effect at once');
    assert.equal(settings.recall, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a fallback list that is not a short list of model ids pauses the automatic activities like any invalid setting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-bad-fallback-models-'));
  try {
    const file = join(dir, 'settings.json');
    for (const value of ['model-a', [1], [''], ['two words'], ['a,b'], Array.from({ length: 9 }, (_, i) => `m${i}`), ['x'.repeat(129)], null]) {
      writeFileSync(file, JSON.stringify({ distillFallbackModels: value }));
      const settings = settingsOf({}, file);
      assert.deepEqual([settings.recall, settings.autoDistill], [false, false], JSON.stringify(value));
      assert.match(settings.error, /invalid or unreadable/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
