// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { atom, derived, plugin, read, set, update, type Tone } from 'orca'

import { AGENT_NAMES } from './agent-names.mjs'
import { messages } from './messages'
import type { AgentId, AgentOverview, Draft, DraftAction, Evolver, SetupStep } from './protocol'

const OVERVIEW_TIMEOUT_MS = 45_000
const ACTION_TIMEOUT_MS = 120_000
const DRAFTS_PER_PAGE = 10

export type Agent = { id: AgentId; label: string }
export type AgentDraft = Draft & { agent: Agent }
type Notice = { tone: Tone; text: string }
type PendingAction = { agent: AgentId; id: string; action: DraftAction }

export const AGENTS = AGENT_NAMES as readonly Agent[]

export const overviews = atom<Partial<Record<AgentId, AgentOverview>>>({})
export const notice = atom<Notice | null>(null)
export const pending = atom<PendingAction | null>(null)
export const isActing = atom(false)
const draftLimit = atom(DRAFTS_PER_PAGE)

const HIDES_DRAFTS = new Set<AgentOverview['state']>(['outdated', 'disabled', 'unknown'])

const evolverOf = (overview?: AgentOverview): Evolver | null => (overview && 'evolver' in overview ? overview.evolver : null)

export const engine = derived(() => AGENTS.map(({ id }) => evolverOf(read(overviews)[id])).find(Boolean)?.engine ?? null)
const allDrafts = derived<AgentDraft[]>(() =>
  AGENTS.flatMap((agent) => (evolverOf(read(overviews)[agent.id])?.drafts ?? []).map((draft) => ({ ...draft, agent }))))
export const shownDrafts = derived(() => read(allDrafts).slice(0, read(draftLimit)))
export const nextPageSize = derived(() => Math.min(DRAFTS_PER_PAGE, read(allDrafts).length - read(shownDrafts).length))
export const isChecked = derived(() => AGENTS.every(({ id }) => read(overviews)[id]))
export const unreadAgents = derived(() => AGENTS.filter(({ id }) => {
  const overview = read(overviews)[id]
  return overview ? HIDES_DRAFTS.has(overview.state) : false
}))

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const newestCheck: Partial<Record<AgentId, symbol>> = {}

async function checkAgent(agent: AgentId): Promise<void> {
  const check = Symbol(agent)
  newestCheck[agent] = check
  const overview = await plugin
    .request('agent.overview', { agent }, { timeoutMs: OVERVIEW_TIMEOUT_MS })
    .catch((error: unknown): AgentOverview => ({ state: 'unknown', reason: reasonOf(error) }))
  if (newestCheck[agent] === check) update(overviews, (known) => ({ ...known, [agent]: overview }))
}

export async function checkAll(): Promise<void> {
  set(overviews, {})
  set(notice, null)
  await Promise.all(AGENTS.map(({ id }) => checkAgent(id)))
}

export async function openSetup(agent: Agent, step: SetupStep): Promise<void> {
  try {
    const answer = await plugin.request('agent.setup', { agent: agent.id, step })
    set(notice, answer.opened
      ? { tone: 'accent', text: messages().opened(agent.label) }
      : { tone: 'warning', text: messages().notOpened[answer.reason] })
  } catch (error) {
    set(notice, { tone: 'danger', text: reasonOf(error) })
  }
}

export const showMoreDrafts = () => update(draftLimit, (limit) => limit + DRAFTS_PER_PAGE)

async function outcomeOf(chosen: PendingAction): Promise<Notice> {
  try {
    const { ok, text } = await plugin.request('draft.act', chosen, { timeoutMs: ACTION_TIMEOUT_MS })
    return { tone: ok ? 'success' : 'danger', text }
  } catch (error) {
    return { tone: 'danger', text: reasonOf(error) }
  }
}

export async function confirmPending(): Promise<void> {
  const chosen = read(pending)
  if (!chosen || read(isActing)) return
  set(isActing, true)
  set(notice, await outcomeOf(chosen))
  await checkAgent(chosen.agent)
  set(isActing, false)
  set(pending, null)
}
