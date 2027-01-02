// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

export type AgentId = 'claude-code' | 'codex' | 'grok' | 'antigravity'
export type SetupStep = 'install' | 'update' | 'trust'
export type DraftAction = 'publish' | 'discard'
export type DraftActionRequest = { agent: AgentId; action: DraftAction; id: string; revision: string }

export type Draft = { id: string; title: string; summary: string; revision?: string }

export type Evolver = {
  engine: { running: boolean; isSignedIn: boolean }
  lastDistillation: string
  publishesByItself: boolean
  drafts: Draft[]
}

export type AgentOverview =
  | { state: 'ready' | 'untrusted' | 'recall-disabled' | 'recall-disabled-by-settings'; version?: string; evolver: Evolver }
  | { state: 'outdated' | 'disabled'; version?: string }
  | { state: 'absent' | 'missing' | 'unsupported' }
  | { state: 'unknown'; reason: string }

export type SetupAnswer = { opened: true } | { opened: false; reason: 'no_workspace' | 'not_local' | 'workspace_unverified' }

declare module 'orca' {
  interface PluginRequests {
    'agent.overview': { input: { agent: AgentId }; output: AgentOverview }
    'agent.setup': { input: { agent: AgentId; step: SetupStep }; output: SetupAnswer }
    'draft.act': { input: DraftActionRequest; output: { ok: boolean; text: string } }
  }
}
