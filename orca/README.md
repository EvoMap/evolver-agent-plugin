# Evolver for Orca

A sidebar panel that sets up [Evolver](https://evomap.ai) for the coding agents you run in Orca, and shows what they
learned. Evolver gives an agent a memory of strategies that worked; each agent gets it from its own `evolver-plugin`,
and this panel installs and watches those plugins.

## What the panel does

- **Agents.** Whether Claude Code, Codex, Grok and Antigravity have `evolver-plugin`, and the setup actions each needs:
  install it, update it, or, in Codex, trust its hooks again after an update. A step opens a terminal in your
  workspace and runs the agent's own command there, where you can watch it.
- **Drafts.** Review the lessons your agents distilled. Confirm to submit a draft to the EvoMap Hub for review or
  discard it.
- **Evolver itself.** Whether it runs on this computer and is signed in to the Hub.

## Requirements

- Orca 1.4.259 or newer on macOS or Linux. Windows is not supported yet.
- Node.js 22.13 or newer on the `PATH`.
- `evolver-plugin` 1.0.27 or newer in each agent; the panel offers the update for an older one.
  Older bundles that can list drafts still show them. Update the bundle before publishing or discarding from Orca.
- A workspace on this computer. The panel does not set up agents on SSH, WSL or paired hosts.

The panel checks the local CLI profiles resolved from its environment. An Orca chat may use a different profile.
For Codex, use `/hooks` in a CLI session that uses the same Codex home as the chat you want to set up. The
`UserPromptSubmit` hook must be enabled for recall to work. With the plugin enabled, you can still manage existing
drafts in the panel when that hook is off.

## Access

Orca shows this plugin as **Full access**, because it runs code on your computer: it asks each agent's CLI for its
plugins, runs the installed plugin's own status and draft commands, and opens a terminal when you press a setup step.
It asks Orca for `workspace:read`, to find the focused workspace, and `terminal:send`, to open that terminal.

## Review before installing

Orca shows the data flows before opening Install or Update. On a fresh setup, **Recall** and **Auto Distill** are off.
Enable either in that agent's card after setup, and turn it off there at any time. When enabling Auto Distill,
confirm that it may also process eligible work turns saved before it was turned on. These choices apply to the
local agent profile the panel checks. They are kept on update and also apply when that profile runs outside Orca. Use
the host bundle released alongside this panel. Older bundles do not enforce these choices. After updating, restart
any agent session still running the older bundle. For an existing installation, use **Set up privacy** or **Update**
on its agent card to apply the Orca preferences. Earlier automatic settings do not carry over as consent.
Resetting the Orca preferences keeps both switches off until you choose again.

The panel can read local engine health and list existing drafts without enabling either feature.

## Data flows

- **Recall.** `evolver-plugin` sends the prompt to the local Evolver Proxy after filtering recognized credentials.
  The request can also include the filtered session task, title, and recent prompts and replies. The Proxy can use
  this data to search the EvoMap Hub. Reuse reports also go through the Proxy and are paused while Recall is off.
  You can still search on demand.
- **Distillation and publishing.** Distillation can send a filtered work record to the agent's model and sends
  proposed methods to the local Proxy. You can still distill on demand while Auto Distill is off. Publishing
  submits a draft to the EvoMap Hub for review. When separately enabled, automatic publishing
  also submits confirmed drafts from background distillation. Automatic publishing is off by default.
- **The Evolver engine** is a separate npm package, `@evomap/evolver`, that `evolver-plugin` installs. Its published
  JavaScript is obfuscated. This plugin neither contains nor downloads it.

The source of this plugin and of `evolver-plugin` is in
[EvoMap/evolver-agent-plugin](https://github.com/EvoMap/evolver-agent-plugin).
