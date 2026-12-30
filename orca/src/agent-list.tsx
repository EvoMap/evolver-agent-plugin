// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { Badge, Button, Card, Heading, read, Row, Stack, Text, type Tone } from 'orca'

import { messages } from './messages'
import { AGENTS, openSetup, overviews, type Agent } from './panel-state'
import type { AgentOverview, SetupStep } from './protocol'

const TONES: Partial<Record<AgentOverview['state'], Tone>> = {
  ready: 'success', untrusted: 'warning', 'recall-disabled': 'warning', 'recall-disabled-by-settings': 'warning', outdated: 'warning', unknown: 'danger',
}
const NEXT_STEPS: Partial<Record<AgentOverview['state'], SetupStep>> = { missing: 'install', outdated: 'update', untrusted: 'trust' }

function detailsOf(overview: AgentOverview): string[] {
  const text = messages()
  return [
    'version' in overview && overview.version ? `evolver-plugin ${overview.version}` : null,
    text.hints[overview.state],
    overview.state === 'unknown' ? overview.reason : null,
    'evolver' in overview ? overview.evolver.lastDistillation : null,
    'evolver' in overview && overview.evolver.publishesByItself ? text.publishesByItself : null,
  ].filter((detail) => typeof detail === 'string')
}

function AgentCard({ agent }: { agent: Agent }) {
  const text = messages()
  const overview = read(overviews)[agent.id]
  const step = overview && NEXT_STEPS[overview.state]
  const steps: SetupStep[] = step ? [step] : []
  const needsDraftUpdate = overview && 'evolver' in overview && overview.evolver.drafts.some(({ revision }) => !revision)
  if (needsDraftUpdate && step !== 'update') steps.push('update')
  return (
    <Card>
      <Stack gap="xs">
        <Row justify="between">
          <Text weight="medium" truncate>{agent.label}</Text>
          <Badge tone={overview ? TONES[overview.state] ?? 'neutral' : 'neutral'}>{overview ? text.states[overview.state] : text.checking}</Badge>
        </Row>
        {overview ? detailsOf(overview).map((detail) => <Text muted size="xs">{detail}</Text>) : null}
        {steps.length ? <Row gap="xs">{steps.map((step) => (
          <Button key={step} size="xs" onPress={() => openSetup(agent, step)}>{text.steps[step]}</Button>
        ))}</Row> : null}
      </Stack>
    </Card>
  )
}

export function AgentList() {
  return (
    <Stack gap="sm">
      <Heading level={2}>{messages().agents}</Heading>
      {AGENTS.map((agent) => <AgentCard key={agent.id} agent={agent} />)}
    </Stack>
  )
}
