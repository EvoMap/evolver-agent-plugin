// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { Badge, Button, Card, EmptyState, Heading, read, Row, set, Stack, Text } from 'orca'

import { messages } from './messages'
import { confirmPending, isActing, isChecked, nextPageSize, pending, showMoreDrafts, shownDrafts, unreadAgents, type AgentDraft } from './panel-state'
import type { DraftAction } from './protocol'

const ACTIONS: readonly DraftAction[] = ['publish', 'discard']

function DraftButtons({ draft }: { draft: AgentDraft }) {
  const text = messages()
  const { revision } = draft
  if (!revision) return <Text muted size="xs">{text.draftNeedsUpdate}</Text>
  const chosen = read(pending)
  const isBusy = read(isActing)
  if (chosen?.id !== draft.id || chosen.agent !== draft.agent.id || chosen.revision !== revision) {
    return (
      <Row gap="xs">
        {ACTIONS.map((action) => (
          <Button size="xs" variant="outline" disabled={isBusy} onPress={() => set(pending, { agent: draft.agent.id, id: draft.id, action, revision })}>
            {text.act[action]}
          </Button>
        ))}
      </Row>
    )
  }
  return (
    <Row gap="xs">
      <Button size="xs" variant="solid" tone={chosen.action === 'discard' ? 'danger' : 'accent'} disabled={isBusy} onPress={() => confirmPending(chosen)}>{text.confirm[chosen.action]}</Button>
      <Button size="xs" variant="ghost" disabled={isBusy} onPress={() => set(pending, null)}>{text.cancel}</Button>
    </Row>
  )
}

function DraftCard({ draft }: { draft: AgentDraft }) {
  return (
    <Card>
      <Stack gap="xs">
        <Text weight="medium">{draft.title}</Text>
        <Text muted size="xs">{draft.summary}</Text>
        <Row justify="between" wrap>
          <Badge>{draft.agent.label}</Badge>
          <DraftButtons draft={draft} />
        </Row>
      </Stack>
    </Card>
  )
}

export function DraftList() {
  const text = messages()
  const drafts = read(shownDrafts)
  const more = read(nextPageSize)
  const unread = read(unreadAgents)
  return (
    <Stack gap="sm">
      <Heading level={2}>{text.drafts}</Heading>
      {drafts.map((draft) => <DraftCard key={`${draft.agent.id}:${draft.id}`} draft={draft} />)}
      {more > 0 ? <Button variant="ghost" onPress={showMoreDrafts}>{text.showMore(more)}</Button> : null}
      {unread.length > 0 ? <Text muted size="xs">{text.unreadDrafts(unread.map(({ label }) => label))}</Text> : null}
      {drafts.length === 0 && unread.length === 0 && read(isChecked) ? <EmptyState title={text.noDrafts} description={text.noDraftsHint} icon="lightbulb" /> : null}
    </Stack>
  )
}
