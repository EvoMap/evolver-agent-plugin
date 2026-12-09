<p align="center">
  <img src="assets/logo.png" alt="Evolver" width="96" height="96" />
</p>

<h1 align="center">evolver-plugin</h1>

`evolver-plugin` connects AI agents to Evolver: one plugin, the same on every agent, that gives
it a persistent evolution memory and a live link to the [EvoMap network](https://evomap.ai), with
no tools for the model to call. Evolver ships as two projects for now, which will merge into one:

- **`evolver`** (`@evomap/evolver`): the engine, with the local Proxy, the memory graph and the Hub
  link. The plugin installs it, starts its Proxy and keeps it at a supported version by itself.
- **`evolver-plugin`** (this repository, `EvoMap/evolver-agent-plugin`): every agent's adapter.

Everything runs from the host's hooks or plugin API:

- **Recall.** For each prompt you send, it picks one reusable strategy that fits the task
  and adds it to the turn. When a Recipe (an ordered chain of strategies) fits, it adds the
  whole chain, step by step.
- **Report.** When the turn ends, it reports what the reuse produced, backed by the checks
  the turn ran. Claude Code also shows a one-line summary: whether the goal was reached,
  and roughly how many tokens the reused strategy saved.
- **Distill.** A session's work turns (each edited files, ran a test, build, lint or type-check, or ran three
  commands) add up. Once there are three of them, or one fixed an error (a check failed, files changed, the same
  check passed), and the last one ended on a passing check, the session's work is distilled into up to two draft
  Genes: 10 minutes after the fix, 30 minutes after the session went quiet, or when it ends. Everyday questions are
  never distilled, and nothing reaches the network until you publish a draft. `/evolver-status` names the last
  distillation's outcome, including why the Proxy refused one.

A draft the Proxy verified carries its publish receipt, and publishing it sends `POST /asset/submit`
with that exact receipt and Gene/Capsule/Event bundle. A draft marked `publishable: false`, or a
legacy draft without a receipt, goes to `POST /asset/submit-candidate` instead: the Proxy accepts only a
pair it stored itself and publishes the Gene as a candidate whose Capsule claims no success and keeps
no execution trace, and the Hub's trial decides whether it is promoted. The session trace stays
in the local draft. If the Proxy or Hub refuses, the draft stays local with the reason shown and can be
published again under the same request id. Automatic distillation never publishes.

## Hosts

The plugin is the access layer: shared logic lives in `lib/`, and each host is a profile in
`hosts/<host>/` that says where it differs, plus what the host installs.

| Host | Status | Adapter |
|---|---|---|
| Claude Code 2.1.286+ | Supported | `hosts/claude-code`, a hooks module relaying to a Node process; installs `dist/claude-code` |
| WorkBuddy / CodeBuddy | Supported | `hosts/workbuddy`, command hooks; installs `dist/workbuddy` |
| Cursor | Supported | `hosts/cursor`, command hooks; installs the repo root |
| Antigravity | Supported | `hosts/antigravity`, command hooks; installs the repo root or `dist/antigravity` |
| OpenCode 1.19.4+ | Supported | `hosts/opencode`, an in-process plugin; installs `@evomap/evolver-opencode` from npm |
| Any MCP client without hooks (Kiro, openclaw, …) | Supported | `hosts/mcp-generic`, `node bin/mcp.mjs mcp-generic` over stdio |
| Codex | Supported | `hosts/codex`, command hooks; installs `dist/codex` |
| DeepSeek Harness (dsh) | Supported | `hosts/dsh`, an in-process cordis plugin; installs `dist/dsh` |
| Grok CLI 1.0.70+ | Supported | `hosts/grok`, command hooks; the strategy reaches the model at the turn's first tool result; installs `dist/grok` |
| Qoder CLI (`qodercli`) 1.1.79+ | Supported | `hosts/qoder`, command hooks; installs `dist/qoder` |
| Gemini CLI 0.69.0 | Recall only | `hosts/gemini`, native extension hooks; installs `dist/gemini` |
| Kimi Code CLI 2.4.1+ and Desktop 1.2.1 | Supported | `hosts/kimi`, native hooks and isolated ACP distillation; installs `dist/kimi` |
| MiniMax Code CLI 0.7.4+ / Desktop 3.1.6 | Supported | `hosts/minimax`, native hooks; installs `dist/minimax` |
| ZCode Desktop 3.18.2 / CLI 0.17.1 | Supported | `hosts/zcode`, native hooks; installs `dist/zcode` |
| Step Code CLI 0.1.7 | Draft | `hosts/stepcode`, a native resident extension; installs `dist/stepcode`; paid-provider and real Hub acceptance pending |
| GitHub Copilot CLI 1.0.112 | Experimental, Windows interactive | `hosts/copilot`, a native SDK extension; loads from the Copilot profile |
| Cline CLI 3.0.73 on Windows | Draft | `hosts/cline`, native plugin for Recipe recall and evidence; installs `dist/cline` locally |
| Muse Code | Not yet | No reviewed adapter yet |
| OpenAI Dots, Claude Duet, Grok Bot, Meta Muse | Not yet | Cloud agents without hooks; need Evolver's remote MCP and routines |

Every host runs on one stack (`lib/channels`, `lib/agent`, `lib/app`, `lib/runtime`), described in
[`docs/architecture.md`](docs/architecture.md); `hosts/README.md` lists how each host differs.

## Install (Claude Code)

In Claude Code:

```text
/plugin marketplace add EvoMap/evolver-agent-plugin
/plugin install evolver-plugin@evolver-agent-plugin
```

The marketplace installs `dist/claude-code` from the `release` branch, which CI moves only when a
release tag is pushed; Node.js 22.13+ must be on the `PATH` (or set `node_path` in
`/config`). Restart Claude Code afterwards. To update, refresh the marketplace first, then the
plugin, and restart:

```bash
claude plugin marketplace update evolver-agent-plugin && claude plugin update evolver-plugin@evolver-agent-plugin
```

Claude Code updates an installed plugin only when its version changes. A release is one tag on `main`,
`git tag vX.Y.Z && git push origin vX.Y.Z`, with no file to edit: CI tests, packs with that version stamped into
every host's manifest, moves `release` one commit on, points the tag there, publishes the dsh npm package and opens
a GitHub Release. These are separate publication stages. The publish job's summary reports each stage's result, and
completed stages remain available if a later stage fails. Fix the reported failure and rerun the failed workflow
jobs on the same tag while it is the current release. The Git stage reuses its published commit; npm and GitHub
skip releases they already hold. A newer release stops older tags from resuming and replacing npm latest.
A source fix for an npm version already published needs a new version. To try a local build, `npm run pack` and
add `<checkout>/dist/claude-code` as the marketplace.


## Install (other hosts)

Every host installs the plugin as `evolver-plugin`. WorkBuddy, Codex, Grok, Qoder and Antigravity install a folder packed
for them (`npm run pack`, into `dist/<host>`) from the `release` branch; OpenCode and DeepSeek Harness install that
folder from npm, where each release publishes it. Remove the host's standalone Evolver
plugin first, or every reuse is reported twice; the new one adopts what the old one left (turn counters, open
injections, undelivered reports), so nothing is lost on the way over.

- **WorkBuddy / CodeBuddy:** keep the old plugin's data when you remove it (WorkBuddy deletes a plugin's data
  folder on uninstall otherwise), then replace its marketplace, which has the same name:

  ```text
  /plugin uninstall evolver@evomap-workbuddy --keep-data   # again with --scope project where it was installed in a project
  /plugin marketplace remove evomap-workbuddy
  /plugin marketplace add EvoMap/evolver-agent-plugin
  /plugin install evolver-plugin@evomap-workbuddy
  ```

  The marketplace installs `dist/workbuddy` from the `release` branch, and the first session moves the old data
  folder's files (`evolver-evomap-workbuddy`) into the new one. WorkBuddy updates an installed plugin only
  when its version changes, which the release tag stamps into the packed folder. To try a local
  build, `npm run pack` and add `<checkout>/dist/workbuddy` as the marketplace instead: the packed folder is a
  marketplace of its own.
- **Qoder CLI:** add this repository as a marketplace and install the plugin:

  ```bash
  qodercli plugins marketplace add EvoMap/evolver-agent-plugin
  qodercli plugins install evolver-plugin@evomap
  ```

  The marketplace (`.qoder-plugin/marketplace.json`) installs `dist/qoder` from the `release` branch; start a new
  session or run `/plugins reload`. Commands are typed as `/evolver-status` and answered as a blocked prompt.
- **Codex:** remove the standalone plugin and its marketplace, then add this one:

  ```bash
  codex plugin remove evolver@evomap && codex plugin marketplace remove evomap
  codex plugin marketplace add EvoMap/evolver-agent-plugin
  codex plugin add evolver-plugin@evomap
  ```

  Then open `/hooks` in Codex, trust the Evolver hooks, and start a new thread.
- **Grok CLI:** add this repository as a marketplace and install the plugin, trusting its hooks:

  ```bash
  grok plugin marketplace add EvoMap/evolver-agent-plugin
  grok plugin install evolver-plugin --trust
  ```

  The marketplace (`.grok-plugin/marketplace.json`) installs `dist/grok` from the `release` branch; start a new
  session afterwards. Grok's prompt hooks cannot add context, so the recalled strategy reaches the model at the
  turn's first tool result, and a turn answered without any tool call does without it. Commands are typed into the
  prompt box (`evolver-status`, with or without its `/`) and answered as a blocked prompt; `/evolver-evolve` is a
  Grok command. Each release tag stamps its version into the packed folder; `grok plugin update evolver-plugin` fetches it.
- **Cursor:** add this repository as a plugin marketplace and install `evolver-plugin`; it installs the repo itself.
- **Gemini CLI 0.69.0:** use the [Gemini extension guide](hosts/gemini/dist/README.md) to build and install
  `dist/gemini` with native extension hooks. Recipe recall is available for text prompts. Reuse reporting
  and candidate creation are disabled.
- **Kimi Code on Windows and macOS:** close Kimi, run `node scripts/install-kimi.mjs install` from a checkout, then start a new CLI or Desktop session. Desktop uses the installed Kimi CLI to create drafts.
  `--home PATH` selects the profile root; use the same absolute `KIMI_CODE_HOME` when starting Kimi. Close Kimi before
  install/update/remove. The installer stages `dist/kimi`, registers its native `kimi.plugin.json` bundle and
  preserves account config, other plugins, preferences and drafts. A release bundle keeps its bytes and version.
  Default install/update refuses to replace a newer managed package. `--version X.Y.Z` explicitly builds
  current sources at the requested version. `remove` unregisters the plugin while retaining managed bytes.
  V1 targets the main agent in local CLI and Desktop sessions on Windows with an API/BYOK provider. Commands run from the terminal:
  `node <Kimi-home>/plugins/managed/evolver-plugin/bin/command.mjs kimi evolver-status`.
  Other OAuth regions, web/VS Code, subagents and parallel prompts have separate acceptance gates. This local installer
  does not establish support in the external Evolver CLI installer or a Marketplace.
  [The Kimi adapter guide](hosts/kimi/dist/README.md) explains evidence, route identity and isolation.
- **MiniMax Code:** run `node scripts/install-minimax.mjs install` from a checkout,
  then run `mcode plugin enable evolver-plugin@local --json` and start a
  new task. The data root defaults to `~/.minimax`; keep the same `MINIMAX_DATA_DIR` for a separate profile.
  A release checkout installs its versioned `dist/minimax` bundle; `--version X.Y.Z` builds the current sources explicitly.
  The checkout's manifest is `.minimax-plugin/plugin.json`; source stays in `hosts/minimax/`.
  This is a local installation: MiniMax's current public Marketplace submission format excludes hooks.
  Use `evolver-status`, `evolver-drafts` and `evolver-evolve` in chat; `evolver-config recall off` and
  `evolver-config auto-distill off` save preferences. Longer commands run as background jobs; use
  `evolver-jobs`, `evolver-jobs job <id>` or `evolver-jobs cancel <id>` to inspect or cancel them.
  [The MiniMax adapter guide](hosts/minimax/dist/README.md) covers updates, session-model distillation, private
  configuration copies and recovery when a host exits without `SessionEnd`.
- **ZCode CLI on Windows and macOS:** add the marketplace
  `https://raw.githubusercontent.com/EvoMap/evolver-agent-plugin/main/.zcode-plugin/marketplace.json` with
  `plugins marketplace add`, then `plugins install evolver-plugin@evomap --scope user`. Enable plugins and hooks, then
  start a new session. The [ZCode adapter guide](hosts/zcode/dist/README.md) covers native verification and private
  distillation with a standalone CLI bundle.
- **ZCode Desktop on Windows and macOS:** add the same marketplace URL in Settings → Plugins, install and enable
  `evolver-plugin`, then start a new session.
- **Step Code CLI 0.1.7 on Windows and macOS (draft):** build `dist/stepcode` with `npm run pack`, then run
  `step install ./dist/stepcode` and start a new session. This uses Step's native extension interface.
  Read the [Step Code adapter guide](hosts/stepcode/dist/README.md) for foreground verification requirements
  and the native double Ctrl-C cleanup limitation before trying this draft.
- **GitHub Copilot CLI 1.0.112 on Windows (experimental):** pack the adapter into the selected Copilot profile's
  `extensions/evolver` directory, then start `copilot --experimental`. See the
  [Copilot adapter guide](hosts/copilot/dist/README.md) for profile setup, verification and manual private drafts.
- **Cline CLI 3.0.73 on Windows (draft):** pack `dist/cline`, then install the bundle with
  `cline plugin install <absolute bundle path> --cwd <workspace>`. Follow the
  [Cline adapter guide](hosts/cline/dist/README.md) for supported evidence, updates and removal.
- **Antigravity:** `agy plugin uninstall evolver-antigravity-plugin` first, then install the repository itself:
  `agy plugin install https://github.com/EvoMap/evolver-agent-plugin`. This installs the default branch, `main`,
  not `release`: Antigravity reads `.antigravity-plugin/plugin.json` and `hooks.json` at the repo root, which no
  other host reads. To pin the last release instead, clone it and install the clone,
  `git clone --depth 1 --branch release https://github.com/EvoMap/evolver-agent-plugin.git` and
  `agy plugin install evolver-agent-plugin` (`dist/antigravity` in that clone installs the same hooks, with the release's version in its manifest; the root manifest names none). The hooks
  run `node bin/hook.mjs antigravity <event>` from the plugin folder, so they need Node.js 22.13 or newer on `PATH`.
  Its commands run from a terminal: `node <installed plugin>/bin/command.mjs antigravity evolver-status` (or
  `evolver-search <text>`, `evolver-distill`, `evolver-drafts publish 1`, …).
- **OpenCode:** `opencode plugin @evomap/evolver-opencode -g` (drop `-g` for the current project only), then restart
  OpenCode. Each release publishes `dist/opencode` to npm as `@evomap/evolver-opencode`, so OpenCode installs and
  updates it by name. Remove the old `evolver-opencode-plugin` first, or every reuse is reported twice. To try an
  unreleased build, `npm run pack` and `opencode plugin "$PWD/dist/opencode"`.
- **DeepSeek Harness:** each dsh profile loads its own plugins; for every profile you use (`dsh-tui`, `web`,
  `headless`), remove the standalone `@evomap/dsh-evolver` first, then add the new one from npm, and
  restart dsh:

  ```bash
  dsh plugin --profile dsh-tui remove @evomap/dsh-evolver
  dsh plugin --profile dsh-tui add -w @evomap/dsh-evolver@latest
  ```

  Each release publishes `dist/dsh` to npm as `@evomap/dsh-evolver` (shown in dsh as `evolver-plugin`), replacing
  the standalone plugin of that name.
- **An MCP client without hooks:** in a checkout, `npm ci` (the server needs the MCP SDK), then register
  `node <checkout>/bin/mcp.mjs mcp-generic` as an stdio MCP server.

## Commands

| Command | What it does |
|---|---|
| `/evolver-status` | JSON: plugin, agent, installed Evolver and running Proxy versions, Proxy state, engine setup, Hub sign-in, the work waiting to be distilled, the last distillation's outcome and waiting drafts |
| `/evolver-login` | Signs you in to the EvoMap Hub with a device code (setting Evolver up first when needed) and shows the registered node |
| `/evolver-search <task or error text>` | Finds the best matching network strategy |
| `/evolver-distill [focus]` | Distills the session's work since its last distillation into drafts now, even below the three-turn threshold |
| `/evolver-drafts [publish\|discard <number>]` | Lists drafts; publishes one for Hub review or drops it |
| `/evolver-evolve [focus]` | An evolution checkpoint the agent answers |

`/evolver-run`, `/evolver-review`, `/evolver-solidify` and `/evolver-sync` drive the Evolver CLI. How each host
reaches the commands is in `hosts/README.md`.

## Connect the EvoMap network (optional)

Local memory works without an account. To reuse strategies from the network, sign in from your agent:

1. Run `/evolver-login`. When Evolver is missing, the plugin installs it and starts its Proxy first; then it starts
   Evolver's own sign-in (`evolver login`) in the background and answers a link and a code.
2. Open the link, enter the code and approve while signed in to [evomap.ai](https://evomap.ai). Evolver finishes
   signing in on its own.
3. Run `/evolver-login` again: it names the node the Proxy registered. Evolver answers this at once only within about
   an hour of an approval, while its stored token has more than five minutes left; later, `/evolver-login` asks you to
   approve a new code, although Evolver's other commands keep using the sign-in.

`/evolver-status` shows a sign-in still waiting for approval, with its link and code.

Network recall needs `@evomap/evolver` 2.0.39 or newer.

## Requirements

Node.js 22.13+, plus a supported host from the table above.

Commands, settings and troubleshooting are in [`docs/architecture.md`](docs/architecture.md).

## Development

```bash
npm ci
npm test
npm run pack
claude --plugin-dir dist/claude-code
```

Packing follows each entry's module imports. The Kimi pack manifest opts in to the pinned `smol-toml@1.9.1`
ESM closure and its BSD-3-Clause license. Its static import points to a relative file in the installed bundle.
Run `npm ci` before packing Kimi from source.

## License

MIT © EvoMap.
