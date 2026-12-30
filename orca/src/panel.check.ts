// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { defineCheck } from 'orca/testing'

import type { AgentId, AgentOverview, Draft } from './protocol'

const evolver = (drafts: Draft[] = [], engine = { running: true, isSignedIn: true }) => ({
  engine,
  lastDistillation: 'Last distillation: stored "Keep patched vendor files when merging Go modules", 1 h ago.',
  publishesByItself: false,
  drafts,
})

const DRAFTS = [
  { id: 'a1', revision: 'revision-a1', title: 'Include the lockfile in the CI cache key', summary: 'A cache keyed on the branch alone restores stale modules after a dependency bump. Hash the lockfile into the key and restore by prefix.' },
  { id: 'a2', revision: 'revision-a2', title: 'Reproduce before changing the retry logic', summary: 'Three of four retry fixes hid the real timeout. Reproduce it with a slowed upstream first, then change one limit at a time.' },
]

const answering = (overviews: Record<AgentId, AgentOverview>) => ({
  requests: { 'agent.overview': ({ agent }: { agent: AgentId }) => overviews[agent] },
})

export default defineCheck({
  mixed: answering({
    'claude-code': { state: 'ready', version: '1.0.27', evolver: evolver(DRAFTS) },
    codex: { state: 'untrusted', version: '1.0.27', evolver: evolver() },
    grok: { state: 'missing' },
    antigravity: { state: 'outdated', version: '1.0.23' },
  }),
  firstRun: answering({ 'claude-code': { state: 'missing' }, codex: { state: 'missing' }, grok: { state: 'absent' }, antigravity: { state: 'absent' } }),
  signedOut: answering({
    'claude-code': { state: 'ready', version: '1.0.27', evolver: evolver([], { running: true, isSignedIn: false }) },
    codex: { state: 'unknown', reason: 'codex did not answer in time.' },
    grok: { state: 'disabled', version: '1.0.27' },
    antigravity: { state: 'absent' },
  }),
})
