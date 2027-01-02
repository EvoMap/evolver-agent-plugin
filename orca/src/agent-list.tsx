// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { Badge, Button, Callout, Card, Heading, read, Row, set, Stack, Text, type Tone } from 'orca'

import { messages } from './messages'
import { AGENTS, distillReview, openSetup, overviews, savePreference, savingPreference, setupReview, type Agent } from './panel-state'
import type { AgentOverview, PrivacyFeature, SetupStep } from './protocol'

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

const FEATURES = ['recall', 'auto-distill'] as const

function AgentCard({ agent }: { agent: Agent }) {
  const text = messages()
  const overview = read(overviews)[agent.id]
  const review = read(setupReview)
  const reviewedStep = review?.agent === agent.id ? review.step : null
  const evolver = overview && 'evolver' in overview ? overview.evolver : undefined
  const preferences = evolver?.preferences
  const saving = read(savingPreference)
  const reviewingDistill = read(distillReview) === agent.id && preferences?.['auto-distill'] === false
  const toggle = (feature: PrivacyFeature, enabled: boolean) => savePreference({ agent: agent.id, feature, enabled })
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
        {reviewedStep ? (
          <Stack gap="xs">
            <Heading level={3}>{text.privacy}</Heading>
            <Text size="xs">{text.privacyText}</Text>
            <Text size="xs">{text.setupPrivacy}</Text>
            <Row gap="xs" wrap>
              <Button size="xs" onPress={() => openSetup(agent, reviewedStep, true)}>{text.continueSetup[reviewedStep]}</Button>
              <Button size="xs" variant="ghost" onPress={() => set(setupReview, null)}>{text.cancelSetup}</Button>
            </Row>
          </Stack>
        ) : steps.length ? <Row gap="xs">{steps.map((step) => (
          <Button key={step} size="xs" onPress={() => openSetup(agent, step)}>{text.steps[step]}</Button>
        ))}</Row> : null}
        {!reviewedStep && evolver?.needsPrivacySetup && !steps.includes('update')
          ? <Button size="xs" variant="outline" onPress={() => openSetup(agent, 'update')}>{text.setUpPrivacy}</Button>
          : null}
        {reviewingDistill ? (
          <Stack gap="xs">
            <Callout tone="warning">{text.distillWarning}</Callout>
            <Row gap="xs" wrap>
              <Button size="xs" disabled={saving} onPress={() => savePreference({ agent: agent.id, feature: 'auto-distill', enabled: true }, true)}>
                {text.confirmDistill}
              </Button>
              <Button size="xs" variant="ghost" onPress={() => set(distillReview, null)}>{text.cancelDistill}</Button>
            </Row>
          </Stack>
        ) : preferences ? <Row gap="xs" wrap>{FEATURES.map((feature) => (
          <Button key={feature} size="xs" variant="outline" disabled={saving}
            onPress={() => toggle(feature, !preferences[feature])}>{text.preference[feature][preferences[feature] ? 'off' : 'on']}</Button>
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
