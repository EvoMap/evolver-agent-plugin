import assert from 'node:assert/strict';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { fileStoresOf } from '../../lib/runtime/store/file-stores.js';
import { agentOverview } from '../../orca/src/agent-overview.mjs';
import { listCodexHooks } from '../../orca/src/codex-hooks.mjs';
import { fakeProxy } from '../helpers/fake-proxy.js';
import { fakeMachine } from './fake-machine.js';

let proxy;
before(async () => { proxy = await fakeProxy({ status: { running: true, node_id: 'node_test', hub_auth_status: 'ok' } }); });
after(() => proxy.close());

const machineOf = (t) => fakeMachine(t, { home: proxy.env.HOME });
const claudeEntry = (installPath, extra = {}) => ({ id: 'evolver-plugin@evolver-agent-plugin', version: '1.2.3', enabled: true, installPath, ...extra });
const codexHook = (root, trustStatus, extra = {}) => ({ pluginId: 'evolver-plugin@evomap', sourcePath: join(root, 'hooks', 'hooks.json'), eventName: 'userPromptSubmit', trustStatus, enabled: true, ...extra });

test('an installed plugin shows its version, the engine and its waiting drafts', async (t) => {
  const machine = machineOf(t);
  machine.lists('claude', [{ id: 'other@somewhere', enabled: true, installPath: '/nowhere' }, claudeEntry(machine.packed('claude-code'))]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'claude-code' });
  await drafts.update(() => [{ id: 'd1', title: 'Retry with backoff', summary: 'Cap the attempts.', assets: [], sessionId: 's' }]);

  const overview = await agentOverview('claude-code', { env: machine.env });

  assert.equal(overview.state, 'ready');
  assert.equal(overview.version, '1.2.3');
  assert.deepEqual(overview.evolver.engine, { running: true, isSignedIn: true });
  assert.equal(overview.evolver.lastDistillation, 'No distillation has run yet.');
  assert.equal(overview.evolver.publishesByItself, false);
  const [{ revision, ...draft }] = overview.evolver.drafts;
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(draft, { id: 'd1', title: 'Retry with backoff', summary: 'Cap the attempts.' });
});

test('Grok and Antigravity are read from what their own listings report', async (t) => {
  const machine = machineOf(t);
  machine.lists('grok', [{ name: 'evolver-plugin', path: machine.packed('grok'), version: '1.2.3', status: 'installed' }]);
  machine.lists('agy', [{ name: 'evolver-plugin', path: machine.packed('antigravity'), enabled: true }]);

  for (const agent of ['grok', 'antigravity']) {
    const overview = await agentOverview(agent, { env: machine.env });
    assert.equal(overview.state, 'ready', agent);
    assert.equal(overview.version, '1.2.3', agent);
  }
});

test('Grok names the checkout its marketplace install lives in, and the plugin is read from inside it', async (t) => {
  const machine = machineOf(t);
  const checkout = join(machine.root, 'grok-checkout');
  mkdirSync(join(checkout, 'dist'), { recursive: true });
  renameSync(machine.packed('grok'), join(checkout, 'dist', 'grok'));
  machine.lists('grok', [{ name: 'without-a-path' }, { name: 'evolver-plugin', path: checkout, version: '1.2.3', status: 'installed' }]);

  const overview = await agentOverview('grok', { env: machine.env });
  assert.equal(overview.state, 'ready');
  assert.equal(overview.version, '1.2.3');
});

test('a plugin installed from the source, which names no release, shows no version', async (t) => {
  const machine = machineOf(t);
  machine.lists('agy', [{ name: 'evolver-plugin', path: fileURLToPath(new URL('../..', import.meta.url)), enabled: true }]);
  const overview = await agentOverview('antigravity', { env: machine.env });
  assert.equal(overview.state, 'ready');
  assert.equal('version' in overview, false);
});

test('Codex runs no hook it has not trusted since the plugin changed, so the agent needs trust', async (t) => {
  const machine = machineOf(t);
  const root = machine.packed('codex');
  const rows = [
    ['ready', ['trusted', 'trusted']],
    ['ready', ['managed']],
    ['untrusted', ['trusted', 'modified']],
    ['untrusted', ['untrusted']],
  ];
  for (const [state, statuses] of rows) {
    machine.codexHooks(statuses.map((status) => codexHook(root, status)));
    const overview = await agentOverview('codex', { env: machine.env });
    assert.equal(overview.state, state, statuses.join());
    assert.equal(overview.version, '1.2.3');
  }
});

test('Codex shows its drafts when the prompt hook is disabled or missing', async (t) => {
  const machine = machineOf(t);
  const root = machine.packed('codex');
  const stop = codexHook(root, 'trusted', { eventName: 'stop' });
  const disabledPrompt = codexHook(root, 'trusted', { enabled: false });
  const draft = { id: 'd1', title: 'Retry with backoff', summary: 'Cap the attempts.' };
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'codex' });
  await drafts.update(() => [{ ...draft, assets: [], sessionId: 's' }]);

  for (const hooks of [[stop, disabledPrompt], [stop]]) {
    machine.codexHooks(hooks);
    const overview = await agentOverview('codex', { env: machine.env });
    assert.equal(overview.state, 'recall-disabled');
    assert.deepEqual(overview.evolver.drafts.map(({ id, title, summary }) => ({ id, title, summary })), [draft]);
  }

  machine.codexHooks([disabledPrompt]);
  assert.deepEqual(await agentOverview('codex', { env: machine.env }), { state: 'disabled' });
});

test('Codex prefers the enabled EvoMap plugin over another marketplace with the same name', async (t) => {
  const machine = machineOf(t);
  const archive = join(machine.root, 'archived-codex');
  mkdirSync(archive);
  const other = codexHook(archive, 'untrusted', { pluginId: 'evolver-plugin@archive-local' });
  const official = codexHook(machine.packed('codex'), 'trusted');

  machine.codexHooks([other, official]);
  const overview = await agentOverview('codex', { env: machine.env });
  assert.equal(overview.state, 'ready');
  assert.equal(overview.version, '1.2.3');
});

test('the panel shows recall turned off by the effective Evolver settings', async (t) => {
  const machine = machineOf(t);
  machine.codexHooks([codexHook(machine.packed('codex'), 'trusted')]);
  machine.lists('claude', [claudeEntry(machine.packed('claude-code'))]);

  for (const agent of ['codex', 'claude-code']) {
    const overview = await agentOverview(agent, { env: { ...machine.env, EVOLVER_RECALL: 'off' } });
    assert.equal(overview.state, 'recall-disabled-by-settings', agent);
    assert.ok(Array.isArray(overview.evolver.drafts), agent);
  }
});

test('an agent without the plugin, with it turned off, or not on this computer says so', async (t) => {
  const machine = machineOf(t);
  assert.deepEqual(await agentOverview('claude-code', { env: machine.env }), { state: 'absent' });
  assert.deepEqual(await agentOverview('codex', { env: machine.env }), { state: 'absent' });

  machine.lists('claude', []);
  machine.codexHooks([{ pluginId: null, sourcePath: '/home/hooks.json', trustStatus: 'trusted', enabled: true }]);
  assert.deepEqual(await agentOverview('claude-code', { env: machine.env }), { state: 'missing' });
  assert.deepEqual(await agentOverview('codex', { env: machine.env }), { state: 'missing' });

  machine.lists('claude', [claudeEntry('/nowhere', { enabled: false })]);
  assert.deepEqual(await agentOverview('claude-code', { env: machine.env }), { state: 'disabled', version: '1.2.3' });
});

test('an enabled install wins over a turned-off one in another scope', async (t) => {
  const machine = machineOf(t);
  machine.lists('claude', [claudeEntry('/nowhere', { enabled: false }), claudeEntry(machine.packed('claude-code'))]);
  assert.equal((await agentOverview('claude-code', { env: machine.env })).state, 'ready');
});

test('a plugin from before the panel could read it needs an update', async (t) => {
  const machine = machineOf(t);
  const withoutScript = join(machine.root, 'old-claude');
  mkdirSync(withoutScript);
  machine.lists('claude', [claudeEntry(withoutScript, { version: '1.0.26' })]);
  assert.deepEqual(await agentOverview('claude-code', { env: machine.env }), { state: 'outdated', version: '1.0.26' });

  const withoutJson = join(machine.root, 'old-grok');
  mkdirSync(join(withoutJson, 'bin'), { recursive: true });
  writeFileSync(join(withoutJson, 'bin', 'command.mjs'), "console.log('Unknown command --json. Usage: node bin/command.mjs grok <command>');");
  machine.lists('grok', [{ name: 'evolver-plugin', path: withoutJson, version: '1.0.23' }]);
  assert.deepEqual(await agentOverview('grok', { env: machine.env }), { state: 'outdated', version: '1.0.23' });
});

test('a version no listing reports is left out, since Orca refuses an answer with an undefined field', async (t) => {
  const machine = machineOf(t);
  machine.lists('agy', [{ name: 'evolver-plugin', path: machine.root, enabled: true }]);
  machine.codexHooks([codexHook(machine.root, 'trusted')]);
  for (const agent of ['antigravity', 'codex']) assert.deepEqual(await agentOverview(agent, { env: machine.env }), { state: 'outdated' });

  machine.lists('agy', [{ name: 'evolver-plugin', path: machine.root, enabled: false }]);
  assert.deepEqual(await agentOverview('antigravity', { env: machine.env }), { state: 'disabled' });
});

test('a listing that fails, hangs or answers something else is reported, not guessed at', async (t) => {
  const machine = machineOf(t);
  machine.script('claude', "console.error('config is broken'); process.exit(3);");
  assert.deepEqual(await agentOverview('claude-code', { env: machine.env }), { state: 'unknown', reason: 'config is broken' });

  machine.script('grok', "console.log('not a listing');");
  assert.deepEqual(await agentOverview('grok', { env: machine.env }), { state: 'unknown', reason: 'grok answered with something other than a plugin list.' });

  machine.script('agy', 'setInterval(() => {}, 1000);');
  assert.deepEqual(await agentOverview('antigravity', { env: machine.env, timeoutMs: 300 }), { state: 'unknown', reason: 'agy did not answer in time.' });

  machine.script('codex', 'setInterval(() => {}, 1000);');
  assert.deepEqual(await agentOverview('codex', { env: machine.env, timeoutMs: 300 }), { state: 'unknown', reason: 'codex did not answer in time.' });
});

test('a listing ends in time even while a process it started holds its output open', async (t) => {
  const machine = machineOf(t);
  machine.script('agy', `
import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' });
setInterval(() => {}, 1000);
`);
  const startedAt = Date.now();
  assert.deepEqual(await agentOverview('antigravity', { env: machine.env, timeoutMs: 500 }), { state: 'unknown', reason: 'agy did not answer in time.' });
  assert.ok(Date.now() - startedAt < 4_000);
});

test('a listing ended by a signal names the signal', async (t) => {
  const machine = machineOf(t);
  machine.script('agy', "process.kill(process.pid, 'SIGKILL');");
  assert.deepEqual(await agentOverview('antigravity', { env: machine.env }), { state: 'unknown', reason: 'agy failed (SIGKILL).' });
});

test('a hook listing of another shape is reported, and never ends the worker', async (t) => {
  const machine = machineOf(t);
  for (const listing of [{}, null, { data: [{}] }, { data: [null] }]) {
    machine.codexAnswers(listing);
    assert.deepEqual(await agentOverview('codex', { env: machine.env }), { state: 'unknown', reason: 'codex answered with something other than a hook list.' }, JSON.stringify(listing));
  }
});

test('a long hook listing is read whole, as Codex wrote it', async (t) => {
  const machine = machineOf(t);
  const hooks = Array.from({ length: 200 }, (_, index) => ({ key: `hook-${index}`, command: "echo $$ $& $' ".padEnd(1_000, '.') }));
  machine.codexHooks(hooks);
  assert.deepEqual(await listCodexHooks({ env: machine.env, timeoutMs: 20_000 }), { ok: true, hooks });
});

test('a home folder that is gone is not taken for an agent that is', async (t) => {
  const machine = machineOf(t);
  machine.lists('claude', []);
  machine.codexHooks([]);
  const home = join(machine.root, 'gone');
  for (const agent of ['claude-code', 'codex']) {
    assert.deepEqual(await agentOverview(agent, { env: { ...machine.env, HOME: home } }), { state: 'unknown', reason: `The home folder ${home} does not exist.` });
  }
});

test('a command the plugin could not carry out shows its own reason', async (t) => {
  const machine = machineOf(t);
  const plugin = (answer) => {
    const root = join(machine.root, 'failing');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'bin', 'command.mjs'), `console.log(${JSON.stringify(JSON.stringify(answer))});`);
    machine.lists('grok', [{ name: 'evolver-plugin', path: root, version: '1.2.3' }]);
  };
  plugin({ ok: false, text: '/evolver-status failed: state is locked' });
  assert.deepEqual(await agentOverview('grok', { env: machine.env }), { state: 'unknown', version: '1.2.3', reason: '/evolver-status failed: state is locked' });
  plugin({ ok: true, text: JSON.stringify({ settings: {} }) });
  assert.deepEqual(await agentOverview('grok', { env: machine.env }), { state: 'outdated', version: '1.2.3' }, 'a draft answer without drafts');
  plugin({ ok: true });
  assert.deepEqual(await agentOverview('grok', { env: machine.env }), { state: 'outdated', version: '1.2.3' });
});

test('a long draft text is cut, so one draft never costs the whole panel', async (t) => {
  const machine = machineOf(t);
  machine.lists('grok', [{ name: 'evolver-plugin', path: machine.packed('grok'), version: '1.2.3' }]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'grok' });
  await drafts.update(() => [{ id: 'd1', title: 'T'.repeat(5_000), summary: 'S'.repeat(50_000), assets: [], sessionId: 's' }]);

  const [draft] = (await agentOverview('grok', { env: machine.env })).evolver.drafts;

  assert.equal(draft.title.length, 200);
  assert.equal(draft.summary.length, 600);
  assert.match(draft.summary, /S…$/);
});

test('Windows is not supported yet, and nothing is run to find out', async () => {
  assert.deepEqual(await agentOverview('codex', { env: { PATH: '' }, platform: 'win32' }), { state: 'unsupported' });
});

test('an agent the panel does not know is refused', async () => {
  await assert.rejects(agentOverview('nope', { env: {} }), /Unknown agent "nope"/);
});
