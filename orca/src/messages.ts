// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { env } from 'orca'

import type { AgentOverview, DraftAction, SetupAnswer, SetupStep } from './protocol'

const english = {
  refresh: 'Check again',
  checking: 'Checking…',
  agents: 'Agents',
  drafts: 'Drafts to review',
  states: {
    ready: 'Ready',
    untrusted: 'Needs trust',
    'recall-disabled': 'Recall off',
    'recall-disabled-by-settings': 'Recall off',
    outdated: 'Needs an update',
    disabled: 'Turned off',
    absent: 'Not on this computer',
    missing: 'Not installed',
    unsupported: 'Not on Windows yet',
    unknown: 'Could not check',
  } satisfies Record<AgentOverview['state'], string>,
  hints: {
    untrusted: 'Codex runs none of the plugin until you trust its hooks again, which every plugin update asks for.',
    outdated: 'This version of evolver-plugin cannot answer the panel.',
    disabled: 'Turn evolver-plugin on in this agent to use Evolver.',
    'recall-disabled': 'Open /hooks in the Codex profile you want to use and enable the Evolver UserPromptSubmit hook. If the hook is missing, check the plugin installation.',
    'recall-disabled-by-settings': 'Automatic recall is turned off in the Evolver settings for this profile. You can still search on demand.',
  } as Partial<Record<AgentOverview['state'], string>>,
  steps: { install: 'Install', update: 'Update', trust: 'Review hooks' } satisfies Record<SetupStep, string>,
  opened: (agent: string) => `Opened a terminal for ${agent}. Check again once it is done.`,
  notOpened: {
    no_workspace: 'Open a workspace first: setup runs in a terminal there.',
    not_local: 'Open a workspace on this computer first: setup cannot run on another host.',
    workspace_unverified: 'Orca could not verify that the focused workspace is on this computer. Switch to another local workspace and try again.',
  } satisfies Record<Extract<SetupAnswer, { opened: false }>['reason'], string>,
  engineRunning: 'Evolver is running and signed in to the EvoMap Hub.',
  engineSignedOut: 'Evolver is running but not signed in. Type /evolver-login in one of the agents.',
  engineStopped: 'Evolver is not running. Start a session in an agent that has the plugin: it starts Evolver.',
  publishesByItself: 'Publishes confirmed drafts by itself.',
  unreadDrafts: (agents: string[]) => `Drafts of ${agents.join(', ')} cannot be read yet.`,
  noDrafts: 'No drafts are waiting',
  noDraftsHint: 'Agents write one when a session solved something worth keeping.',
  draftNeedsUpdate: 'Update evolver-plugin to publish or discard this draft.',
  act: { publish: 'Publish', discard: 'Discard' } satisfies Record<DraftAction, string>,
  confirm: { publish: 'Publish to the Hub', discard: 'Discard for good' } satisfies Record<DraftAction, string>,
  cancel: 'Cancel',
  showMore: (count: number) => `Show ${count} more`,
  privacy: 'What leaves this computer',
  privacyText:
    'For recall, evolver-plugin sends your prompt and, when relevant, the task, title, and recent prompts and replies to the local Evolver Proxy after filtering recognized credentials. The Proxy can search the Hub and send reuse reports. Distillation can send a filtered work record to the agent’s model and sends proposed methods to the Proxy. Publishing submits a draft to the EvoMap Hub for review. If auto-publish is enabled, confirmed background drafts can also be submitted automatically. EVOLVER_RECALL=off turns off automatic recall, and EVOLVER_AUTO_DISTILL=off turns off background distillation. Manual search and distillation are still available.',
}

const chinese: typeof english = {
  refresh: '重新检查',
  checking: '检查中…',
  agents: 'Agent',
  drafts: '待处理草稿',
  states: {
    ready: '正常',
    untrusted: '待信任',
    'recall-disabled': '召回已关闭',
    'recall-disabled-by-settings': '召回已关闭',
    outdated: '需要更新',
    disabled: '已停用',
    absent: '本机没有安装',
    missing: '未安装插件',
    unsupported: '暂不支持 Windows',
    unknown: '检查失败',
  },
  hints: {
    untrusted: '重新信任之前，Codex 不会运行这个插件。插件每次更新后都需要重新信任。',
    outdated: '当前版本的 evolver-plugin 还不能被面板读取。',
    disabled: '在这个 Agent 里启用 evolver-plugin 后才能使用 Evolver。',
    'recall-disabled': '在对应的 Codex 配置中打开 /hooks，启用 Evolver 的 UserPromptSubmit 钩子。如果缺少该钩子，请检查插件安装。',
    'recall-disabled-by-settings': '当前配置的 Evolver 设置已关闭自动召回。仍可按需搜索。',
  },
  steps: { install: '安装', update: '更新', trust: '检查 hook' },
  opened: (agent) => `已为 ${agent} 打开终端，完成后请重新检查。`,
  notOpened: {
    no_workspace: '请先打开一个工作区，安装命令会在它的终端里运行。',
    not_local: '请先打开本机上的工作区，安装命令不能在其他主机上运行。',
    workspace_unverified: 'Orca 无法确认当前工作区是否位于本机。请切换到另一个本机工作区后重试。',
  },
  engineRunning: 'Evolver 正在运行，已登录 EvoMap Hub。',
  engineSignedOut: 'Evolver 正在运行，但还没有登录。请在任一 Agent 里输入 /evolver-login。',
  engineStopped: 'Evolver 没有运行。在装有插件的 Agent 里开始一次会话，它会自动启动。',
  publishesByItself: '已开启自动发布，确认过的草稿会自行发布。',
  unreadDrafts: (agents) => `暂时读不到 ${agents.join('、')} 的草稿。`,
  noDrafts: '没有待处理的草稿',
  noDraftsHint: '会话解决了值得保留的问题后，Agent 会写一条草稿。',
  draftNeedsUpdate: '请更新 evolver-plugin 后再发布或丢弃这条草稿。',
  act: { publish: '发布', discard: '丢弃' },
  confirm: { publish: '确认发布到 Hub', discard: '确认丢弃' },
  cancel: '取消',
  showMore: (count) => `再显示 ${count} 条`,
  privacy: '哪些内容会离开本机',
  privacyText:
    '召回时，evolver-plugin 会过滤可识别的凭据，再将提示发送给本机 Evolver Proxy。请求也可能包含会话任务、标题及最近的提问和回复。Proxy 可向 Hub 查询策略并上报复用结果。提炼时，经过过滤的工作记录可能会发送给 Agent 的模型，提炼出的方法会发送给本机 Proxy。发布草稿会将其提交至 EvoMap Hub 审核。开启自动发布后，后台提炼确认的草稿也可自动提交。设置 EVOLVER_RECALL=off 可关闭自动召回，设置 EVOLVER_AUTO_DISTILL=off 可关闭后台提炼，仍可手动搜索和提炼。',
}

export const messages = () => (env.locale.toLowerCase().startsWith('zh') ? chinese : english)
