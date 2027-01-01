import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { fileStoresOf } from '../../lib/runtime/store/file-stores.js';
import { agentOverview } from '../../orca/src/agent-overview.mjs';
import { actOnDraft } from '../../orca/src/draft-action.mjs';
import { openSetupTerminal } from '../../orca/src/setup-terminal.mjs';
import { setPreference } from '../../orca/src/preference.mjs';
import activate from '../../orca/src/worker.mjs';
import { fakeProxy } from '../helpers/fake-proxy.js';
import { fakeMachine } from './fake-machine.js';

let proxy;
before(async () => { proxy = await fakeProxy(); });
after(() => proxy.close());

function orcaIn({ focused = 'w1', workspaces = [{ id: 'w1', hostId: 'local' }], truncated = false } = {}) {
  const opened = [];
  const answers = {
    'workspace.readContext': () => (focused ? { workspaceId: focused } : null),
    'workspace.list': () => ({ workspaces, truncated }),
    'terminal.create': (params) => { opened.push(params); return { terminalId: 't1' }; },
  };
  return { opened, host: { call: async (method, params) => answers[method](params) } };
}

test('a draft is discarded by its id, and a refusal is told apart from a success', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  machine.lists('grok', [{ name: 'evolver-plugin', path: machine.packed('grok'), version: '1.2.3' }]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'grok' });
  await drafts.update(() => ['1234567890', 'other'].map((id) => ({ id, title: id, summary: '', assets: [], sessionId: 's' })));
  const [{ id, revision }] = (await agentOverview('grok', { env: machine.env })).evolver.drafts;
  const act = (action) => actOnDraft({ agent: 'grok', action, id, revision }, { env: machine.env });

  assert.deepEqual(await act('discard'), { ok: true, text: 'Discarded "1234567890".' });
  assert.deepEqual((await drafts.read()).map(({ id }) => id), ['other']);
  const refused = await act('publish');
  assert.equal(refused.ok, false);
  assert.match(refused.text, /draft changed or is no longer available/i);
});

test('an enabled Codex plugin can discard a draft with its prompt hook turned off', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const root = machine.packed('codex');
  const hook = { pluginId: 'evolver-plugin@evomap', sourcePath: join(root, 'hooks', 'hooks.json'), trustStatus: 'trusted' };
  machine.codexHooks([
    { ...hook, eventName: 'userPromptSubmit', enabled: false },
    { ...hook, eventName: 'stop', enabled: true },
  ]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'codex' });
  await drafts.update(() => [{ id: 'keep-on-recall-off', title: 'Retry lesson', summary: '', assets: [], sessionId: 's' }]);

  const [{ id, revision }] = (await agentOverview('codex', { env: machine.env })).evolver.drafts;
  const answer = await actOnDraft({ agent: 'codex', action: 'discard', id, revision }, { env: machine.env });
  assert.deepEqual(answer, { ok: true, text: 'Discarded "Retry lesson".' });
  assert.deepEqual(await drafts.read(), []);
});

test('Codex draft commands use the enabled copy of the plugin', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const root = machine.packed('codex');
  const legacyRoot = join(machine.root, 'retired-codex');
  const retired = { sourcePath: join(legacyRoot, 'hooks', 'hooks.json'), eventName: 'userPromptSubmit', trustStatus: 'untrusted', enabled: false };
  machine.codexHooks([
    { ...retired, pluginId: 'evolver-plugin@legacy' },
    { ...retired, pluginId: 'evolver-plugin@evomap' },
    { pluginId: 'evolver-plugin@evomap', sourcePath: join(root, 'hooks', 'hooks.json'), eventName: 'stop', trustStatus: 'trusted', enabled: true },
  ]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'codex' });
  await drafts.update(() => [{ id: 'active-copy-draft', title: 'Active copy', summary: '', assets: [], sessionId: 's' }]);

  const overview = await agentOverview('codex', { env: machine.env });
  assert.equal(overview.state, 'recall-disabled');
  assert.deepEqual(overview.evolver.drafts.map(({ id }) => id), ['active-copy-draft']);
  const [{ id, revision }] = overview.evolver.drafts;
  const answer = await actOnDraft({ agent: 'codex', action: 'discard', id, revision }, { env: machine.env });
  assert.deepEqual(answer, { ok: true, text: 'Discarded "Active copy".' });
  assert.deepEqual(await drafts.read(), []);
});

test('a draft action needs a known action and a plugin that can take it', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  await assert.rejects(actOnDraft({ agent: 'grok', action: 'delete', id: 'x' }, { env: machine.env }), /Unknown draft action "delete"/);
  const unversioned = await actOnDraft({ agent: 'grok', action: 'publish', id: 'x' }, { env: machine.env });
  assert.deepEqual(unversioned, { ok: false, text: 'Refresh drafts and review the current version before confirming.' });
  assert.deepEqual(await actOnDraft({ agent: 'grok', action: 'publish', id: 'x', revision: 'a'.repeat(64) }, { env: machine.env }), { ok: false, text: 'evolver-plugin cannot take this now (absent).' });
});

test('an action nothing confirmed is not told as a plain refusal', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const root = join(machine.root, 'cut-off');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin', 'command.mjs'), "console.error('killed half way'); process.exit(1);");
  machine.lists('grok', [{ name: 'evolver-plugin', path: root, version: '1.2.3' }]);
  assert.deepEqual(await actOnDraft({ agent: 'grok', action: 'publish', id: 'x', revision: 'a'.repeat(64) }, { env: machine.env }), {
    ok: false, text: 'Evolver did not confirm this (killed half way). See whether the draft is still listed before you try again.',
  });
});

test('Orca never opens an install or update before the data disclosure is confirmed', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const orca = orcaIn();
  for (const step of ['install', 'update']) {
    for (const input of [{}, { reviewedData: 'true' }]) {
      assert.deepEqual(await openSetupTerminal(orca, { agent: 'codex', step, ...input }, { env: machine.env }),
        { opened: false, reason: 'consent_required' });
    }
  }
  assert.deepEqual(orca.opened, []);
});

test('setup opens a terminal in the focused workspace with the agent\'s own command', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const orca = orcaIn();
  assert.deepEqual(await openSetupTerminal(orca, { agent: 'codex', step: 'install', reviewedData: true }, { env: machine.env }), { opened: true });
  const marker = join(machine.env.HOME, '.evolver', 'state', 'codex-orca-managed');
  assert.ok(existsSync(marker));
  assert.deepEqual(await openSetupTerminal(orca, { agent: 'codex', step: 'trust' }), { opened: true });
  assert.deepEqual(orca.opened, [
    { workspaceId: 'w1', title: 'Evolver · Codex', command: 'codex plugin marketplace add EvoMap/evolver-agent-plugin && codex plugin add evolver-plugin@evomap' },
    { workspaceId: 'w1', title: 'Evolver · Codex', command: 'codex' },
  ]);
});

test('Orca persists two separate choices through the packed host and keeps them on update', async (t) => {
  const server = await fakeProxy();
  t.after(() => server.close());
  const machine = fakeMachine(t, { home: server.env.HOME });
  machine.lists('grok', [{ name: 'evolver-plugin', path: machine.packed('grok'), version: '1.2.3' }]);
  const orca = orcaIn();
  const options = { env: machine.env };
  const choices = async () => (await agentOverview('grok', options)).evolver.preferences;
  const set = (feature, enabled) => setPreference({ agent: 'grok', feature, enabled }, options);

  assert.equal((await set('recall', true)).ok, false, 'a direct request cannot enable unmanaged settings');
  await openSetupTerminal(orca, { agent: 'grok', step: 'install', reviewedData: true }, options);
  assert.deepEqual(await choices(), { recall: false, 'auto-distill': false });
  await assert.rejects(set('recall', 'true'), /Choose an agent/);
  assert.equal((await set('recall', true)).ok, true);
  assert.deepEqual(await choices(), { recall: true, 'auto-distill': false });
  assert.equal((await set('auto-distill', true)).ok, true);
  assert.equal((await set('recall', false)).ok, true);
  await openSetupTerminal(orca, { agent: 'grok', step: 'update', reviewedData: true }, options);
  assert.deepEqual(await choices(), { recall: false, 'auto-distill': true });

  const preferences = join(machine.env.HOME, '.evolver', 'state', 'grok-orca-settings.json');
  rmSync(preferences);
  assert.deepEqual(await choices(), { recall: false, 'auto-distill': false }, 'the host still requires consent without preferences or Orca environment variables');
  assert.equal((await set('recall', true)).ok, true, 'the person can choose again after a reset');
  assert.deepEqual(await choices(), { recall: true, 'auto-distill': false });
});

test('Grok installs again although it refuses a marketplace it already has', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const installed = join(machine.root, 'installed');
  machine.script('grok', `
import { writeFileSync } from 'node:fs';
if (process.argv.includes('marketplace')) process.exit(1);
writeFileSync(${JSON.stringify(installed)}, process.argv.slice(2).join(' '));
`);
  const orca = orcaIn();
  await openSetupTerminal(orca, { agent: 'grok', step: 'install', reviewedData: true }, { env: machine.env });
  execFileSync('/bin/sh', ['-c', orca.opened[0].command], { env: machine.env });
  assert.ok(existsSync(installed));
});

test('setup never runs on another host, where the agents the panel shows are not', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const setup = { agent: 'grok', step: 'install', reviewedData: true };
  const rows = [
    ['no_workspace', orcaIn({ focused: null })],
    ['not_local', orcaIn({ workspaces: [{ id: 'w1', hostId: 'ssh:box' }] })],
    ['workspace_unverified', orcaIn({ workspaces: [] })],
  ];
  for (const [reason, orca] of rows) {
    assert.deepEqual(await openSetupTerminal(orca, setup, { env: machine.env }), { opened: false, reason });
    assert.deepEqual(orca.opened, []);
  }
  assert.deepEqual(await openSetupTerminal(orcaIn({ workspaces: [{ id: 'w1', hostId: null }] }), setup, { env: machine.env }), { opened: true });
});

test('setup distinguishes an unlisted focused workspace from a known remote workspace', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const listedRows = Array.from({ length: 500 }, (_, index) => ({ id: `listed-${index}`, hostId: 'local' }));
  const setup = { agent: 'codex', step: 'update', reviewedData: true };
  const unlisted = orcaIn({ focused: 'other', workspaces: listedRows, truncated: true });
  assert.deepEqual(await openSetupTerminal(unlisted, setup, { env: machine.env }), { opened: false, reason: 'workspace_unverified' });
  assert.deepEqual(unlisted.opened, []);

  const listed = orcaIn({ focused: 'listed-499', workspaces: listedRows, truncated: true });
  assert.deepEqual(await openSetupTerminal(listed, setup, { env: machine.env }), { opened: true });
  assert.equal(listed.opened[0].workspaceId, 'listed-499');
});

test('a step an agent does not have is refused', async () => {
  await assert.rejects(openSetupTerminal(orcaIn(), { agent: 'grok', step: 'trust' }), /Grok has no "trust" step/);
});

test('the worker answers the requests the panel makes', () => {
  const handled = [];
  activate({ panels: { handle: (name) => handled.push(name) } });
  assert.deepEqual(handled, ['agent.overview', 'agent.setup', 'agent.preference', 'draft.act']);
});

test('Orca cannot publish or discard a replacement using the revision it showed before', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  machine.lists('grok', [{ name: 'evolver-plugin', path: machine.packed('grok'), version: '1.2.3' }]);
  const { drafts } = fileStoresOf({ dir: join(proxy.env.HOME, '.evolver', 'state'), agent: 'grok' });
  const original = { id: 'shared', title: 'Original', summary: '', assets: [], sessionId: 's' };
  const replacement = { ...original, title: 'Replacement' };
  await drafts.update(() => [original]);
  const [{ id, revision }] = (await agentOverview('grok', { env: machine.env })).evolver.drafts;
  await drafts.update(() => [replacement]);
  const submitCount = () => proxy.requests.filter(({ path }) => path.startsWith('/asset/submit')).length;
  const before = submitCount();

  for (const action of ['publish', 'discard']) {
    const refused = await actOnDraft({ agent: 'grok', action, id, revision }, { env: machine.env });
    assert.equal(refused.ok, false);
    assert.match(refused.text, /draft changed or is no longer available/i);
  }
  assert.equal(submitCount(), before);
  assert.deepEqual(await drafts.read(), [replacement]);
});

test('a plugin without exact draft actions never receives the legacy publish command', async (t) => {
  const machine = fakeMachine(t, { home: proxy.env.HOME });
  const root = join(machine.root, 'older');
  const calls = join(root, 'actions.jsonl');
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'bin', 'command.mjs'), `
    import { appendFileSync } from 'node:fs';
    const [action] = process.argv.slice(5);
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(action) + '\\n');
    console.log(JSON.stringify({ ok: action === 'publish', text: 'Older plugin action response' }));
  `);
  machine.lists('grok', [{ name: 'evolver-plugin', path: root, version: '1.2.3' }]);

  const answer = await actOnDraft({ agent: 'grok', action: 'publish', id: 'shared', revision: 'a'.repeat(64) }, { env: machine.env });
  assert.equal(answer.ok, false);
  assert.equal(readFileSync(calls, 'utf8').trim(), JSON.stringify('publish-exact'));
});
