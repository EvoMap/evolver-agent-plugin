# Evolver for Orca

A sidebar panel that sets up [Evolver](https://evomap.ai) for the coding agents you run in Orca, and shows what they
learned. Evolver gives an agent a memory of strategies that worked; each agent gets it from its own `evolver-plugin`,
and this panel installs and watches those plugins.

## What the panel does

- **Agents.** Whether Claude Code, Codex, Grok and Antigravity have `evolver-plugin`, and the one step each needs next:
  install it, update it, or, in Codex, trust its hooks again after an update. A step opens a terminal in your
  workspace and runs the agent's own command there, where you can watch it.
- **Drafts.** The lessons your agents distilled and have not published, to publish to the EvoMap Hub or discard. Both
  ask once more before they act.
- **Evolver itself.** Whether it runs on this computer and is signed in to the Hub.

## Requirements

- Orca 1.4.247 or newer on macOS or Linux. Windows is not supported yet.
- Node.js 22.13 or newer on the `PATH`.
- `evolver-plugin` 1.0.27 or newer in each agent; the panel offers the update for an older one.
  Older bundles that can list drafts still show them. Update the bundle before publishing or discarding from Orca.
- A workspace on this computer. The panel does not set up agents on SSH, WSL or paired hosts.

## Access

Orca shows this plugin as **Full access**, because it runs code on your computer: it asks each agent's CLI for its
plugins, runs the installed plugin's own status and draft commands, and opens a terminal when you press a setup step.
It asks Orca for `workspace:read`, to find the focused workspace, and `terminal:send`, to open that terminal.

## What leaves your computer

- **This panel** talks only to Evolver on this computer. Publishing a draft sends that draft to the EvoMap Hub.
- **`evolver-plugin`**, in each agent, sends your prompt, with keys and tokens removed, to the EvoMap Hub to find a
  strategy that fits, and reports how each reused strategy went. `EVOLVER_RECALL=off` turns recall off, and
  `EVOLVER_AUTO_DISTILL=off` stops drafts from being written.
- **The Evolver engine** is a separate npm package, `@evomap/evolver`, that `evolver-plugin` installs. Its published
  JavaScript is obfuscated. This plugin neither contains nor downloads it.

The source of this plugin and of `evolver-plugin` is in
[EvoMap/evolver-agent-plugin](https://github.com/EvoMap/evolver-agent-plugin).
