// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { Callout, Collapsible, Heading, IconButton, read, Row, Stack, Text } from 'orca'

import { AgentList } from './agent-list'
import { DraftList } from './draft-list'
import { messages } from './messages'
import { checkAll, engine, notice } from './panel-state'

export function setup(): void {
  void checkAll()
}

function EngineLine() {
  const current = read(engine)
  const text = messages()
  if (!current) return null
  if (!current.running) return <Callout tone="warning">{text.engineStopped}</Callout>
  return current.isSignedIn ? <Text muted size="xs">{text.engineRunning}</Text> : <Callout tone="warning">{text.engineSignedOut}</Callout>
}

export default function Panel() {
  const text = messages()
  const message = read(notice)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Evolver</Heading>
        <IconButton icon="refresh" label={text.refresh} variant="ghost" onPress={checkAll} />
      </Row>
      <EngineLine />
      {message ? <Callout tone={message.tone}>{message.text}</Callout> : null}
      <AgentList />
      <DraftList />
      <Collapsible title={text.privacy}>
        <Text muted size="xs">{text.privacyText}</Text>
      </Collapsible>
    </Stack>
  )
}
