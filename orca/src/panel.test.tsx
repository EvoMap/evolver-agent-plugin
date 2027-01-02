// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'

import * as panel from './panel'
import type { AgentId, AgentOverview, Draft } from './protocol'

const draft = (id: string): Draft => ({ id, title: `Lesson ${id}`, summary: `What ${id} taught.`, revision: `revision-${id}` })
const ready = (drafts: Draft[] = [], extra = {}): AgentOverview => ({
  state: 'ready',
  version: '1.2.3',
  evolver: { engine: { running: true, isSignedIn: true }, lastDistillation: 'No distillation has run yet.', publishesByItself: false, drafts, ...extra },
})
const everyAgentIs = (overview: AgentOverview): Record<AgentId, AgentOverview> => ({ 'claude-code': overview, codex: overview, grok: overview, antigravity: overview })

let view: TestPanel | undefined
afterEach(() => view?.unmount())

async function shown(overviews: Record<AgentId, AgentOverview>, requests = {}, options = {}) {
  const host = mockHost({ requests: { 'agent.overview': ({ agent }: { agent: AgentId }) => overviews[agent], ...requests } })
  view = await mount(panel, { host, ...options })
  return view
}
const texts = (opened: TestPanel) => JSON.stringify(opened.tree())

test('each state offers the one step that moves it on', async () => {
  const setups: unknown[] = []
  const opened = await shown(
    { 'claude-code': { state: 'missing' }, codex: { ...ready(), state: 'untrusted' } as AgentOverview, grok: { state: 'outdated', version: '1.0.23' }, antigravity: { state: 'absent' } },
    { 'agent.setup': (input: unknown) => { setups.push(input); return { opened: true } } },
  )
  await opened.press({ text: 'Install' })
  assert.match(texts(opened), /local Evolver Proxy/)
  assert.match(texts(opened), /off until you enable them/)
  assert.deepEqual(setups, [])
  await opened.press({ text: 'Cancel setup' })
  assert.deepEqual(setups, [])
  await opened.press({ text: 'Install' })
  await opened.press({ text: 'Continue to install' })
  await opened.press({ text: 'Review hooks' })
  await opened.press({ text: 'Update' })
  await opened.press({ text: 'Continue to update' })
  assert.deepEqual(setups, [
    { agent: 'claude-code', step: 'install', reviewedData: true },
    { agent: 'codex', step: 'trust' },
    { agent: 'grok', step: 'update', reviewedData: true },
  ])
  assert.match(texts(opened), /Opened a terminal for Grok/)
  assert.match(texts(opened), /Not on this computer/)
  assert.deepEqual(opened.errors, [])
  assert.deepEqual(opened.refusals, [])
})

test('recall and automatic distillation require separate choices for the agent', async () => {
  const choices: unknown[] = []
  const preferences = { recall: false, 'auto-distill': false }
  const opened = await shown({ ...everyAgentIs({ state: 'absent' }), codex: ready([], { preferences }) }, {
    'agent.preference': (input: { feature: keyof typeof preferences; enabled: boolean }) => {
      choices.push(input)
      preferences[input.feature] = input.enabled
      return { ok: true, text: 'Saved' }
    },
  })
  assert.deepEqual(choices, [])
  await opened.press({ text: 'Enable Recall' })
  assert.deepEqual(choices, [{ agent: 'codex', feature: 'recall', enabled: true }])
  assert.notEqual(opened.find({ text: 'Enable Auto Distill' }), null)
  await opened.press({ text: 'Enable Auto Distill' })
  assert.equal(choices.length, 1, 'opening the warning does not enable Auto Distill')
  assert.match(texts(opened), /Eligible work turns saved before you enable Auto Distill may also be processed/)
  await opened.press({ text: 'Keep Auto Distill off' })
  assert.equal(choices.length, 1, 'cancelling leaves Auto Distill off')
  assert.notEqual(opened.find({ text: 'Enable Auto Distill' }), null)
  await opened.press({ text: 'Enable Auto Distill' })
  await opened.press({ text: 'Confirm and enable' })
  await opened.press({ text: 'Disable Recall' })
  await opened.press({ text: 'Disable Auto Distill' })
  assert.deepEqual(choices.slice(1), [
    { agent: 'codex', feature: 'auto-distill', enabled: true },
    { agent: 'codex', feature: 'recall', enabled: false },
    { agent: 'codex', feature: 'auto-distill', enabled: false },
  ])
})

test('refresh keeps the current preferences when an older save returns a stale success notice', async () => {
  const preferences = { recall: false, 'auto-distill': false }
  let start!: () => void
  const started = new Promise<void>((resolve) => { start = resolve })
  let respond!: (answer: { ok: boolean; text: string }) => void
  const response = new Promise<{ ok: boolean; text: string }>((resolve) => { respond = resolve })
  let acknowledgeRefresh!: () => void
  const refreshStarted = new Promise<void>((resolve) => { acknowledgeRefresh = resolve })
  let refreshing = false
  const opened = await shown(everyAgentIs({ state: 'absent' }), {
    'agent.overview': ({ agent }: { agent: AgentId }) => {
      if (agent !== 'grok') return { state: 'absent' }
      if (refreshing) acknowledgeRefresh()
      return ready([], { preferences: { ...preferences } })
    },
    'agent.preference': () => {
      preferences['auto-distill'] = true
      start()
      return response
    },
  })

  await opened.press({ text: 'Enable Auto Distill' })
  const saving = opened.press({ text: 'Confirm and enable' })
  await started
  preferences['auto-distill'] = false
  refreshing = true
  const refresh = opened.press({ label: 'Check again' })
  await refreshStarted
  respond({ ok: true, text: 'Recall: off; automatic distillation: on.' })
  await Promise.all([saving, refresh])

  assert.notEqual(opened.find({ text: 'Enable Auto Distill' }), null)
  assert.equal(opened.find({ text: 'Recall: off; automatic distillation: on.' }), null)
})

test('an existing installation can adopt Orca privacy settings through the same update review', async () => {
  const setups: unknown[] = []
  const opened = await shown({ ...everyAgentIs({ state: 'absent' }), grok: ready([], { needsPrivacySetup: true }) }, {
    'agent.setup': (input: unknown) => { setups.push(input); return { opened: true } },
  })
  await opened.press({ text: 'Set up privacy' })
  assert.deepEqual(setups, [])
  await opened.press({ text: 'Continue to update' })
  assert.deepEqual(setups, [{ agent: 'grok', step: 'update', reviewedData: true }])
})

test('setup says why no terminal opened', async () => {
  const opened = await shown(everyAgentIs({ state: 'missing' }), { 'agent.setup': () => ({ opened: false, reason: 'not_local' }) })
  await opened.press(opened.findAll({ text: 'Install' })[0])
  await opened.press({ text: 'Continue to install' })
  assert.match(texts(opened), /Open a workspace on this computer first/)
})

test('a draft is published only after a second press, and then leaves the list', async () => {
  const acted: unknown[] = []
  const overviews = { ...everyAgentIs({ state: 'missing' }), grok: ready([draft('a1')]) }
  const opened = await shown(overviews, {
    'draft.act': (input: unknown) => { acted.push(input); overviews.grok = ready([]); return { ok: true, text: 'Submitted "Lesson a1".' } },
  })
  await opened.press({ text: 'Publish' })
  assert.deepEqual(acted, [])
  await opened.press({ text: 'Publish to the Hub' })
  assert.deepEqual(acted, [{ agent: 'grok', action: 'publish', id: 'a1', revision: 'revision-a1' }])
  assert.match(texts(opened), /Submitted \\"Lesson a1\\"/)
  assert.equal(opened.find({ text: 'Lesson a1' }), null)
})

function recallOff(state: 'recall-disabled' | 'recall-disabled-by-settings', drafts: Draft[] = []): AgentOverview {
  const overview = ready(drafts)
  assert.ok('evolver' in overview)
  return { ...overview, state }
}

test('turning off Codex recall still leaves its drafts available', async () => {
  const acted: unknown[] = []
  const reviewed = draft('c1')
  const overviews: Record<AgentId, AgentOverview> = {
    ...everyAgentIs(ready()),
    codex: recallOff('recall-disabled', [reviewed]),
  }
  const opened = await shown(overviews, {
    'draft.act': (input: unknown) => {
      acted.push(input)
      overviews.codex = recallOff('recall-disabled')
      return { ok: true, text: 'Discarded Lesson c1.' }
    },
  })
  assert.notEqual(opened.find({ text: 'Recall off' }), null)
  assert.match(texts(opened), /\/hooks.*UserPromptSubmit/)
  assert.equal(/cannot be read/.test(texts(opened)), false)
  assert.notEqual(opened.find({ text: 'Publish' }), null)
  await opened.press({ text: 'Discard' })
  await opened.press({ text: 'Discard for good' })
  assert.deepEqual(acted, [{
    agent: 'codex', action: 'discard', id: 'c1', ...('revision' in reviewed && { revision: reviewed.revision }),
  }])
  assert.equal(opened.find({ text: 'Lesson c1' }), null)
})

test('turning off recall in settings explains the setting and leaves drafts available', async () => {
  const opened = await shown({
    ...everyAgentIs(ready()),
    'claude-code': recallOff('recall-disabled-by-settings', [draft('s1')]),
  })
  assert.notEqual(opened.find({ text: 'Recall off' }), null)
  assert.match(texts(opened), /Automatic recall is turned off in the Evolver settings/)
  assert.equal(/UserPromptSubmit|cannot be read/.test(texts(opened)), false)
  assert.notEqual(opened.find({ text: 'Publish' }), null)
  assert.notEqual(opened.find({ text: 'Discard' }), null)
})

test('backing out of a discard keeps the draft', async () => {
  const opened = await shown({ ...everyAgentIs({ state: 'missing' }), grok: ready([draft('a1')]) })
  await opened.press({ text: 'Discard' })
  await opened.press({ text: 'Cancel' })
  assert.notEqual(opened.find({ text: 'Publish' }), null)
})

test('a refused draft stays, with the reason', async () => {
  const opened = await shown({ ...everyAgentIs({ state: 'missing' }), grok: ready([draft('a1')]) }, { 'draft.act': () => ({ ok: false, text: 'The Hub refused it.' }) })
  await opened.press({ text: 'Discard' })
  await opened.press({ text: 'Discard for good' })
  assert.match(texts(opened), /The Hub refused it\./)
  assert.notEqual(opened.find({ text: 'Lesson a1' }), null)
})

test('a refused action reads the list again, since the draft may be gone', async () => {
  const overviews = { ...everyAgentIs({ state: 'missing' }), grok: ready([draft('a1')]) }
  const opened = await shown(overviews, { 'draft.act': () => { overviews.grok = ready([]); return { ok: false, text: 'No draft matches "a1".' } } })
  await opened.press({ text: 'Discard' })
  await opened.press({ text: 'Discard for good' })
  assert.equal(opened.find({ text: 'Lesson a1' }), null)
  assert.match(texts(opened), /No draft matches/)
})

test('an answer that arrives after a newer one is dropped', async () => {
  const late: ((overview: AgentOverview) => void)[] = []
  let isMounted = false
  const host = mockHost({
    requests: {
      'agent.overview': ({ agent }: { agent: AgentId }) =>
        agent === 'grok' && isMounted ? new Promise<AgentOverview>((resolve) => late.push(resolve)) : { state: 'missing' },
    },
  })
  view = await mount(panel, { host })
  isMounted = true
  const refreshes = [view.press({ label: 'Check again' }), view.press({ label: 'Check again' })]
  while (late.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
  late[1]?.(ready([draft('new')]))
  late[0]?.(ready([draft('old')]))
  await Promise.all(refreshes)
  assert.notEqual(view.find({ text: 'Lesson new' }), null)
  assert.equal(view.find({ text: 'Lesson old' }), null)
})

test('drafts the panel cannot read are never called none', async () => {
  const opened = await shown({ 'claude-code': { state: 'outdated', version: '1.0.26' }, codex: { state: 'unknown', reason: 'no answer' }, grok: { state: 'absent' }, antigravity: { state: 'missing' } })
  assert.equal(/No drafts are waiting/.test(texts(opened)), false)
  assert.match(texts(opened), /Drafts of Claude Code, Codex, Antigravity cannot be read yet/)
})

test('unavailable agents do not imply an empty draft list', async () => {
  const opened = await shown(everyAgentIs({ state: 'unsupported' }))
  assert.equal(/No drafts are waiting/.test(texts(opened)), false)
  assert.match(texts(opened), /Drafts of Claude Code, Codex, Grok, Antigravity cannot be read yet/)
})

test('an empty draft list is shown after every agent can be read', async () => {
  const opened = await shown(everyAgentIs(ready()))
  assert.match(texts(opened), /No drafts are waiting/)
  assert.equal(/cannot be read yet/.test(texts(opened)), false)
})

test('absent agents do not hide an empty list from an installed agent', async () => {
  const opened = await shown({ ...everyAgentIs({ state: 'absent' }), grok: ready() })
  assert.match(texts(opened), /No drafts are waiting/)
  assert.equal(/cannot be read yet/.test(texts(opened)), false)
  assert.equal(opened.findAll({ text: 'Not on this computer' }).length, 3)
})

test('readable drafts stay visible when an agent is absent', async () => {
  const opened = await shown({ ...everyAgentIs(ready()), codex: { state: 'absent' }, grok: ready([draft('a1')]) })
  assert.equal(/cannot be read yet/.test(texts(opened)), false)
  assert.notEqual(opened.find({ text: 'Lesson a1' }), null)
})

test('a long list opens ten at a time', async () => {
  const many = Array.from({ length: 23 }, (_, index) => draft(`n${index}`))
  const opened = await shown({ ...everyAgentIs({ state: 'missing' }), grok: ready(many) })
  assert.equal(opened.findAll({ text: 'Publish' }).length, 10)
  await opened.press({ text: 'Show 10 more' })
  await opened.press({ text: 'Show 3 more' })
  assert.equal(opened.findAll({ text: 'Publish' }).length, 23)
})

test('the engine line says what to do when it is stopped or signed out', async () => {
  const stopped = await shown({ ...everyAgentIs({ state: 'missing' }), grok: ready([], { engine: { running: false, isSignedIn: false } }) })
  assert.match(texts(stopped), /Start a session in an agent that has the plugin/)
  await stopped.unmount()
  const signedOut = await shown({ ...everyAgentIs({ state: 'missing' }), grok: ready([], { engine: { running: true, isSignedIn: false } }) })
  assert.match(texts(signedOut), /\/evolver-login/)
})

test('one agent that cannot be checked never hides the others', async () => {
  const host = mockHost({ requests: { 'agent.overview': ({ agent }: { agent: AgentId }) => { if (agent === 'codex') throw new Error('worker stopped'); return ready() } } })
  view = await mount(panel, { host })
  assert.match(texts(view), /worker stopped/)
  assert.equal(view.findAll({ text: 'Ready' }).length, 3)
})

test('the panel speaks Chinese when Orca does', async () => {
  const opened = await shown(everyAgentIs({ state: 'missing' }), {}, { locale: 'zh-CN' })
  assert.equal(opened.findAll({ text: '安装' }).length, 4)
})

test('a replacement with the same id needs a new confirmation', async () => {
  const acted: unknown[] = []
  const overviews = { ...everyAgentIs({ state: 'missing' }), grok: ready([draft('a1')]) }
  const opened = await shown(overviews, {
    'draft.act': (input: unknown) => { acted.push(input); return { ok: true, text: 'Submitted updated lesson.' } },
  })
  await opened.press({ text: 'Publish' })
  assert.notEqual(opened.find({ text: 'Publish to the Hub' }), null)
  overviews.grok = ready([{ ...draft('a1'), title: 'Updated lesson', revision: 'revision-a2' }])
  await opened.press({ label: 'Check again' })
  assert.notEqual(opened.find({ text: 'Updated lesson' }), null)
  assert.equal(opened.find({ text: 'Publish to the Hub' }), null)
  assert.deepEqual(acted, [])
  await opened.press({ text: 'Publish' })
  await opened.press({ text: 'Publish to the Hub' })
  assert.deepEqual(acted, [{ agent: 'grok', action: 'publish', id: 'a1', revision: 'revision-a2' }])
})

test('an older plugin offers an update while draft actions stay unavailable', async () => {
  const oldDraft = { id: 'a1', title: 'Old draft', summary: 'An older plugin wrote this draft.' }
  const overviews = { ...everyAgentIs({ state: 'missing' }), grok: ready([oldDraft]) }
  const setups: unknown[] = []
  const opened = await shown(overviews, {
    'agent.setup': (input: unknown) => { setups.push(input); return { opened: true } },
  })
  assert.notEqual(opened.find({ text: 'Old draft' }), null)
  assert.match(texts(opened), /Update evolver-plugin to publish or discard this draft/)
  assert.equal(opened.find({ text: 'Publish' }), null)
  assert.equal(opened.find({ text: 'Discard' }), null)
  assert.notEqual(opened.find({ text: 'Update' }), null)
  await opened.press({ text: 'Update' })
  await opened.press({ text: 'Continue to update' })
  assert.deepEqual(setups, [{ agent: 'grok', step: 'update', reviewedData: true }])

  overviews.grok = ready([{ ...oldDraft, revision: 'revision-a1' }])
  await opened.press({ label: 'Check again' })
  assert.equal(opened.find({ text: 'Update' }), null)
  assert.notEqual(opened.find({ text: 'Publish' }), null)
  assert.notEqual(opened.find({ text: 'Discard' }), null)
})

test('an untrusted agent with multiple older drafts offers both trust and a single update', async () => {
  const olderDrafts = [
    { id: 'a1', title: 'First draft', summary: 'An older plugin wrote this draft.' },
    { id: 'a2', title: 'Second draft', summary: 'An older plugin wrote this draft.' },
  ]
  const overview = ready(olderDrafts)
  assert.ok('evolver' in overview)
  const opened = await shown({ ...everyAgentIs({ state: 'absent' }), codex: { ...overview, state: 'untrusted' } })
  assert.equal(opened.findAll({ text: 'Update' }).length, 1)
  assert.notEqual(opened.find({ text: 'Review hooks' }), null)
})

test('an outdated overview with older draft data still offers a single update', async () => {
  const overview = ready([{ id: 'a1', title: 'Old draft', summary: 'An older plugin wrote this draft.' }])
  const outdated = { ...overview, state: 'outdated' as const }
  const opened = await shown({ ...everyAgentIs({ state: 'absent' }), grok: outdated })
  assert.equal(opened.findAll({ text: 'Update' }).length, 1)
})
