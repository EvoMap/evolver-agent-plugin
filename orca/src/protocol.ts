// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

export type AgentId = 'claude-code' | 'codex' | 'grok' | 'antigravity'
export type SetupStep = 'install' | 'update' | 'trust'
export type PrivacyFeature = 'recall' | 'auto-distill'
export type PrivacyChoice = { agent: AgentId; feature: PrivacyFeature; enabled: boolean }
export type DraftAction = 'publish' | 'discard'
export type DraftActionRequest = { agent: AgentId; action: DraftAction; id: string; revision: string }

export type Draft = { id: string; title: string; summary: string; revision?: string }

export type Evolver = {
  engine: { running: boolean; isSignedIn: boolean }
  lastDistillation: string
  publishesByItself: boolean
  preferences?: Record<PrivacyFeature, boolean>
  needsPrivacySetup?: true
  drafts: Draft[]
}

export type AgentOverview =
  | { state: 'ready' | 'untrusted' | 'recall-disabled' | 'recall-disabled-by-settings'; version?: string; evolver: Evolver }
  | { state: 'outdated' | 'disabled'; version?: string }
  | { state: 'absent' | 'missing' | 'unsupported' }
  | { state: 'unknown'; reason: string }

export type SetupAnswer = { opened: true } | { opened: false; reason: 'no_workspace' | 'not_local' | 'workspace_unverified' | 'consent_required' }

declare module 'orca' {
  interface PluginRequests {
    'agent.overview': { input: { agent: AgentId }; output: AgentOverview }
    'agent.setup': { input: { agent: AgentId; step: SetupStep; reviewedData?: true }; output: SetupAnswer }
    'agent.preference': { input: PrivacyChoice; output: { ok: boolean; text: string } }
    'draft.act': { input: DraftActionRequest; output: { ok: boolean; text: string } }
  }
}
