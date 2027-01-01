# Hosts

One folder per agent host. A folder holds only where that host differs from its channel's defaults, as an
`AgentProfile` (`profile.js`, see `lib/agent/profile.js`) with small pure readers beside it, plus `dist/`: the
files the host installs and, for an in-process host, its entry modules. A profile never starts a process, takes a
lock or reads a file: what has to run is declared, and `lib/runtime/` runs it. `test/architecture.test.js` checks
that readers import only path, URL and home-folder helpers of Node, and that `dist/` reaches the plugin only through
a channel.

## Difference points

| Point | Field | Default (hook channel) |
|---|---|---|
| Channel | `channel: 'hook' \| 'plugin' \| 'relay' \| 'mcp'`; `relay` is a plugin channel in a Node process that a host's module, which has no Node, starts and talks to over loopback HTTP (`bin/relay.mjs <host>`) | `hook` |
| Events | `events: { hostEvent: canonicalEvent }`, onto `sessionStart`, `prompt`, `toolResult`, `beforeEdit`, `turnEnd`, `sessionEnd`, `command`, `agentGene` | — (MCP: its seven tools) |
| Payload | `payload: { sessionId, turnId, prompt, projectDir, isIgnored, model, transcriptPath, gene, writtenFor }`, each `(payload, context)`; `context` has `env`, `transcriptSize()`, `transcriptSince(offset)`, and `turnStart` at a turn's end. `isIgnored` skips a subagent's event or any other that is no turn of the person's | Claude Code's field names |
| Choice among a PrivateHub's candidates | `payload.choiceModel(payload, context)` → the model that picks one, handed to the host's `model`; null offers them to the agent, `offersBy: 'file' \| 'tool'` saying how it opens one | null, `file` (MCP: `tool`) |
| Session start | `sessionStart: 'event' \| 'owner-change' \| 'connection'` | `event` |
| Answer | `reply: { context, notice, empty, command, turnEnd, late?, lifetime: 'turn' \| 'call', strategyAt: 'prompt' \| 'tool-result', toolResultContext }`, each `(value, hostEvent, payload)`; `lifetime: 'call'` replays the turn's strategy before every model call; `late(answer, late, hostEvent, payload, traced)` lets a host that can add context to a running turn take a recall slower than the wait (`late` resolves to `{ text, show, join }`: `show()` while the turn is open, for a host that adds it before a model step carries it; `join()` books it once one does; `traced`, absent for a turn nobody typed for, resolves to the recall's last trace, which Claude Code pins as its status line under the prompt); `strategyAt: 'tool-result'`, for a host whose prompt hook cannot add context, holds the strategy recalled at the prompt for the open turn, unbooked, and `context(strategy, toolEvent)` answers the turn's first tool hook with it, under that tool event's name, booking it then; a turn with no tool call never gets it. Such a host takes no `owner-change` session start and no `late`; `toolResultContext: true` says `context(strategy, toolEvent)` reaches the model from any tool hook, which turns on the recall after a failed check (a `tool-result` host has it already) | `hookSpecificOutput.additionalContext`, `{}`, `strategyAt: 'prompt'`, `toolResultContext: false` |
| Evidence | `evidence: { toolNote, editedFile \| editedFiles, turnStart?, turnRecord?, source }`: tool notes as hooks see them, or a turn record read from the host's transcript | required |
| Turn end | `turnEnd: { reason → 'answer' \| 'aborted' \| 'refusal' \| 'error' \| 'unknown', answer, unclosed: { settleMs, as } }` | every end is `answer`; a turn with no end closes as `error` at the next prompt |
| Commands | `commands: { entry: 'intercept' \| 'inline-script' \| 'prompt' \| 'tool' \| 'cli-only', parse, sessionOf?(env), scriptArgs?(text), scriptAnswer?(result, script), answerReachesModel }`; a script runs `bin/command.mjs <host> <command> [args…]`, from a host or a terminal; `answerReachesModel` defaults to true for `inline-script`, `prompt` and `tool` | `cli-only` |
| Budgets | `budgets: { prompt, sessionEnd? }`, ms, the host's prompt-hook and session-end-hook timeouts; a recall waits what `prompt` leaves, at most 6 s, and a session end waits for the last turn's end (`turnEnd.unclosed.settleMs`) at most what `sessionEnd` leaves. In a resident process the budget is the wait itself, and 0 makes every recall a late one | `prompt: 5000`, no `sessionEnd` limit |
| Owner | `owner: 'self' \| 'spawner' \| 'parent' \| { ancestor: RegExp } \| { ancestorPath: RegExp }`; `spawner` is the process that started this one with no shell between, on every platform | `parent` |
| Headless model | `model: { kind: 'cli', command: (env) → path \| { names, dirs?(env), accepts?(name, realPath), nodeScriptOnWindows?, windowsShims? }, args(model, prompt, { workdir, preflight, promptPath }), parse, input?(prompt), workdir?: 'empty', promptFile?, env?, shim?, preflight?: { args, parse({ code, stdout }) } } \| { kind: 'sdk', complete? } \| { kind: 'in-session' } \| null`; names are looked up on PATH, then in `dirs`; `preflight` runs first and either hands `args` what it found or stops the run; `promptFile` writes the prompt into the empty folder under that name instead of stdin; `env` sets variables for the run | `null` |
| State | `stateDir(env)` | `~/.evolver/state` |
| Preferences | `settingsFile(env)`; optional JSON file with boolean `recall` and `autoDistill` and an optional `distillFallbackModels` list of model ids; `evolver-config recall\|auto-distill on\|off` saves them | environment only |
| Session model record | `modelRecord: { file(env), query }`; optional read-only SQLite projection, exposed to payload readers as `context.modelRecord(sessionId)` | none |
| Leftovers | `legacy: [{ folder } \| { rename } \| { sessions } \| { ledgers } \| { turns } \| { retention }]` (`folder`: an older install's state folder beside this one, moved in first): what the host's standalone plugin left, adopted file by file until none is left; its unreported injections are reported aborted at the next session start | `[]` |

Hosts whose hook environment preserves them honour `EVOLVER_RECALL=off`, which turns recall off, and `EVOLVER_AUTO_DISTILL=off`, which leaves distillation to `/evolver-distill`. MiniMax strips these inherited variables from native hooks. Every host installs the plugin as `evolver-plugin`.

## Matrix

From each host's reviewed standalone plugin; bold is where it differs from the default.

| Point | Claude Code | WorkBuddy | Cursor | Antigravity | OpenCode | MCP client | Codex | DeepSeek Harness | Grok | Qoder | MiniMax Code |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Channel | **relay**: a hooks module with no Node starts `bin/relay.mjs` and relays each event | hook | hook | hook | **plugin** | **mcp** | hook | **plugin** | hook | hook | hook |
| Prompt from | `turn.start` text, **its origin from `prompt.submit`; a turn nobody typed is recalled for nothing** | payload | payload | **transcript** | **message parts** | **`task` argument** | payload | **the `user` messages of a turn's first `agent/pre-step`** | payload; **a turn grok starts itself (a background task completed: `task-completed-*` id, a prompt of reminders only) is no turn** | payload; **a `<task-notification>` prompt Qoder submits is no turn** | payload |
| Session start | event | event | event | **owner-change** | **first prompt in the instance** | **connection** | event | **`agent/created` (`agent/session-start` before 0.2), or the first step in the process** | event (`new`, or `load` on resume; in `grok -p` it can come after the first prompt, and nothing depends on the order) | event (`startup`, `resume`, `clear`, `new`; **not `compact`**) | event |
| Answer | **`$.session.append` when the recall lands (budget 0), booked at the turn's next `turn.step`; a failed check's recall rides that `tool.call` result's `context` (`toolResultContext`)** | additionalContext | **`{continue, additional_context}`** | **`injectSteps`, replayed each model call; `allow`/`stop` empty answers** | **synthetic part** | **tool result** | additionalContext; **a command blocks the prompt (`decision: block`)** | **a `plugin:evolver` message appended to the step; a late recall joins the turn's next step** | **held at the prompt (grok discards a prompt hook's context) and answered as the turn's first `PostToolUse` or `PostToolUseFailure` `additionalContext`, booked then; a turn with no tool call does without; a tool result names no turn, so a late one of an interrupted turn could carry the next turn's; a notice is a `systemMessage` to the person; a command blocks the prompt** | additionalContext; **a command blocks the prompt (`decision: block`, its answer as `systemMessage`)** | additionalContext; commands block with a user message; Stop may show a user-only summary |
| Evidence | **`tool.call` and what it resolved to; a check is named by its description** | **transcript at turn end** | hook exit codes, **answer from afterAgentResponse** | **transcript step exit codes** | **`metadata.exit`** | **agent-reported** | hook output, **no Bash exit code**; edits from `apply_patch` patches | **`tools/execute` results: bash `value.exitCode`, else its `[exit code: N]` marker** | hook output: **`toolResult.exit_code`; a call moved to the background has no verdict until `get_command_or_subagent_output` returns its task's exit code**; edits from `search_replace`/`write` (and the Cursor preset's `path` keys), absolute | hook output: **Bash `exitCode`, or the `Exit code N` error of PostToolUseFailure; a backgrounded run stays pending** | bash details.execution.exitCode; edit/write paths |
| Turn end | **`turn.complete` reason; the one-line summary as `{ text }`** | **`final_stop_reason`** | **`status`, 3 s settle** | **`terminationReason`, unknown waits** | **`error.name` / `finish`** | **report `outcome`** | Stop, **Interrupt aborts** | **`turn/end` reason; `blocked` aborts** | **`Stop` (`end_turn`), `StopFailure` errs, `StopCancelled` aborts, keyed on `promptId`; the session-end `Stop` is ignored; an unclosed turn aborts after a 2 s settle** | Stop, **StopFailure as an error, the undocumented `QueryEnd` `abort` as aborted** | normal Stop; an unfinished turn closes as error at the next prompt |
| Session end | event, **written only by a listening relay** | event | event, **for its generation** | **none: the next session start reports and distills a session whose owner exited** | **deleted / dispose** | **connection close** | event; **before 0.145 the next session start reports and distills a session whose owner exited** | **`session/disposed`, or the plugin's unload (headless and the TUI never dispose)** | event, **a plugin's hook gets 1.5 s (`budgets.sessionEnd`), so it waits at most 0.7 s for a late turn end** | event | best-effort event; dead-owner recovery at the next session start |
| Commands | **`command.run`, registered from `hooks/commands.json`; evolve sent as a prompt** | **inline-script** | **intercept** | cli-only: `node <plugin>/bin/command.mjs antigravity evolver-status` | **prompt / TUI** | **tool** | **intercept, typed without a slash** | **prompt: the dsh command registry, answered in its UI; `/evolver-evolve` a follow-up turn** | **intercept, typed with or without a slash; `/evolver-evolve` is a command file** | **intercept, with `commands/*.md` fallbacks (`/evolver-plugin:evolver-status`, or `/evolver-status`)** | chat interception; slow commands run as durable jobs with status and cancellation |
| Owner | **spawner: Claude Code, the relay's parent** | parent | **ancestor path `/cursor/`** | **ancestor `agy` / `language_server`** | **self** | **self** | **ancestor `/^codex/i`** | **self** | parent | parent | parent, skipping shells |
| Headless model | **the session's own (`$.model.complete`), run by the module for the relay** | `codebuddy -p`; **the agent writes the Gene when it cannot sign in** | `cursor-agent -p --mode ask` | `agy`, **stream-json on stdin, empty folder** | **SDK helper session** | **in-session** | `codex exec` on the person's own config, **its MCP servers listed and turned off first, hooks and plugins off, JSONL on stdout, empty folder** | **dsh's model service (`llm.stream`) on the session's route** | `grok --prompt-file` on the person's own config, **no tools (`--tools`/`--disallowed-tools`), subagents, plan mode or web search, `--max-turns 1`, empty folder; the Claude Code and Cursor hooks, rules, skills and MCP servers grok imports, its turn summary and memory turned off by env; an answer of more than one model turn refused** | `qodercli -p --output-format json` on the person's sign-in, **`--tools ""`, `--strict-mcp-config`, hooks off, one turn, nothing saved, empty folder** | mcode exec on the captured session route; lightweight, no tools, private config and scratch marker |
| State | default | **plugin data folder** | default | default | default | default | default | default | default | default | PLUGIN_DATA; persistent recall/auto-distill preferences |
| Installed from | **`dist/claude-code` on the `release` branch** (`git-subdir`) | **`dist/workbuddy` on the `release` branch** (`git-subdir`); **the old data folder is moved in** | the repo root (`.cursor-plugin`) | **`dist/antigravity` on the `release` branch** | **`dist/opencode` on the `release` branch (an npm package, not published yet)** | **its MCP config** | **`dist/codex` on the `release` branch** (`git-subdir`, `.agents/plugins/marketplace.json`) | **npm, as `@evomap/dsh-evolver` (`dsh plugin add -w @evomap/dsh-evolver@latest`), published from `dist/dsh` on the `release` branch** | **`dist/grok` on the `release` branch** (`git-subdir`, `.grok-plugin/marketplace.json`) | **`dist/qoder` on the `release` branch** (`git-subdir`, `.qoder-plugin/marketplace.json`) | dist/minimax locally; scripts/install-minimax.mjs stages install/update |

ZCode CLI and Desktop on Windows and macOS use native session and turn IDs and foreground Bash exit codes. The prompt hook returns
`additionalContext`; a recall that misses its wait goes on in the background worker and reaches the model at the turn's
next tool result (`reply.lateAtToolResult`), never at `Stop`, whose added context ZCode drops. The adapter waits for the native `turn_usage` record before using completed work and closes
cancelled turns without a reuse report or distillation evidence. State lives in `ZCODE_PLUGIN_DATA` when the host
sets it. Headless distillation uses the configured standalone CLI bundle or the runtime shipped with Desktop,
with a private copy of the recorded provider route.
[The ZCode adapter guide](zcode/dist/README.md) describes local installation and the runtime configuration paths.

Step Code CLI 0.1.7 on Windows and macOS uses a resident native extension. Recipe guidance is projected into each model request
of the current prompt and is not persisted into the transcript. A plugin turn spans native model steps and ends only
at `agent_settled`; a latched abort, unfinished command or unsupported inline/background check prevents reporting
and candidate creation. Native shell starts and terminal exit metadata are paired by call. SDK completion receives
only a private distillation prompt, no tools or native session transcript, and retains the captured account/model route.
Preferences and private data live under the selected `STEP_CODING_AGENT_DIR` in `evolver-plugin`.
[The Step Code draft guide](stepcode/dist/README.md) records installation, supported commands and acceptance limits.

GitHub Copilot CLI 1.0.112 on Windows uses Copilot's experimental resident SDK extension. Its prompt hook provides
Recipe guidance and native foreground shell events supply verification evidence. Only `session.idle` confirms a
finished interaction. A Stop hook can request more work before that event, and an abort suppresses reuse reports
and candidates for that interaction. See the [Copilot adapter guide](copilot/dist/README.md) for scope,
profile setup and the manual private draft flow.

Cline CLI 3.0.73 on Windows uses native runtime hooks through the plugin channel. Recipe context is added to
the active turn's model requests. The adapter pairs foreground command results by native tool call ID and
uses `afterRun` to confirm completion before allowing new reports or candidates for that turn.
Manual distillation runs on the verified OpenAI-compatible API-key route of the live Windows session
and saves the Proxy's preview as a private draft.
[The Cline draft guide](cline/dist/README.md) describes local package installation and scope.

Kilo Code CLI 7.11.3 on Windows uses a resident plugin that keeps Recipe context in memory for the active user turn.
A loopback server provides native terminal status and shell receipts for reuse reports and local draft candidates.
See the [Kilo adapter guide](kilo/dist/README.md) for the bundle and private draft handoff.

## Adding a host

Kimi Code's local adapter targets CLI 2.4.1 and Desktop 1.2.1 on Windows, and CLI 2.6.3 on macOS, for the main agent in local sessions
with an API/BYOK provider. It also resolves the managed `kimi.com` route with an existing access token. Live managed inference
requires separate acceptance. Its native
root manifest is `kimi.plugin.json`; `scripts/install-kimi.mjs` stages a versioned package under the selected
`KIMI_CODE_HOME` and changes only its owned native registration. Native config, credentials and Evolver state
(`KIMI_CODE_HOME/evolver`) stay outside the package; unregistering retains managed bytes. Other client types,
subagents, parallel prompts and other OAuth regions require separate native acceptance.

Kimi's `UserPromptSubmit` returns `{ message }` to the model. Like ZCode it waits for the native terminal record
before using completed work, here read from the session log (`wire.jsonl` and task metadata): `TurnStarted` binds the
turn's native id and starts the shared turn monitor, Stop and the other lifecycle hooks only restart it, and dead-owner
recovery closes a turn whose session has no end event. Session ids include the native-home scope. Commands use `node <plugin>/bin/command.mjs kimi <command>` from a terminal, without prompt interception.
Distillation captures provider/model/account identity from the native session and uses a private ACP profile with
no user/project hooks, plugins, MCP or skills; missing or changed route identity keeps the candidate for retry.
Windows packed hooks have passed with a loopback fixture provider/Proxy, including native turn-zero evidence,
process ownership and normal cleanup. macOS packed acceptance and real-account acceptance are separate gates; see
[`kimi/dist/README.md`](kimi/dist/README.md).
MiniMax Code's local adapter uses the hook defaults for `session_id`, `turn_id`, prompt and additional context.
Native `details.execution.exitCode` is verification evidence; missing or unfinished shell results count as no check.
State lives in `PLUGIN_DATA`. Its native shell-form hooks use `owner: 'parent'`; on Windows a bounded CIM snapshot
skips shells and identifies the actual runtime process, so the next session can recover a dead owner's work.
There is no fabricated native end event: a read-only session/turn-status projection closes only confirmed native
`failed`/`aborted` turns; the next prompt remains the conservative fallback when metadata is unavailable.
Distillation uses the captured native session provider/model/variant, a private per-run YAML merge and `--mode lightweight`; a scratch
marker also prevents hook re-entry when MiniMax removes `EVOLVER_HEADLESS`. Delivery is local, not Marketplace.
Commands are intercepted in chat. Status, persistent preference changes, draft listings and the evolution
checkpoint fit the hook; longer operations are admitted with `typed.background` to one durable command worker
per profile. `evolver-jobs`, `evolver-jobs job <id>` and `evolver-jobs cancel <id>` expose results and cancellation to the person.
The preferences file survives filtered environments. A read-only v2 model projection captures the verified
turn's route; missing or mismatched metadata prevents completion rather than switching providers. Normal Stop
may show a user-only summary. The turn monitor uses native terminal status only for failure/cancellation;
it never treats a completed database row as successful validation.
`scripts/install-minimax.mjs` stages local installs and updates while retaining data outside the package.

CLI model declarations may additionally use `env(env)` and `configFile: { source(env), prepare(text) }`.
The runtime copies the prepared configuration into its private scratch folder, passes `configPath` to `args`,
and removes the copy and marker on completion, failure or cancellation. No host reader performs file IO.

1. `hosts/<name>/profile.js`: `export default defineProfile({ name, label, channel, events, evidence, … })` with
   only the points that differ; readers that need more than a line go in sibling files.
2. `hosts/<name>/dist/`: the host's hook registration calling `node bin/hook.mjs <name> <hostEvent>` (or its MCP
   config calling `node bin/mcp.mjs <name>`), its commands and manifests, and `pack.json` when the host cannot install
   this repo as it is (it copies one folder, loads every component folder at a plugin's root, or wants a package).
3. The host's manifest at its fixed place in the repo root: the plugin itself when the host installs the repo, or a
   marketplace pointing at `dist/<host>` on the `release` branch, which CI moves when a release tag is pushed.
4. `test/hosts/<name>/`: every reader against payloads from the real host, and the hooks end to end, from a packed
   folder where the host installs one.

No shared host list changes: `lib/agent/registry.js` finds the profile by its folder name. A difference no point covers
yet becomes a new field with a default in `lib/agent/profile.js`, used in one place in `lib/agent/driver.js`.
