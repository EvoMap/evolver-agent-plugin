# Evolver — Codex plugin

Evolver for Codex, powered by [Evolver](https://github.com/EvoMap/evolver) (`@evomap/evolver`) and
[EvoMap](https://evomap.ai): before each prompt it recalls one proven strategy, reports at the turn's end how the
turn that used it went (with the checks it ran as evidence), and distills the session's verified work into draft
Genes once it holds three work turns or a fixed error: 10 minutes after the fix, 30 minutes after the session went
quiet, or when it ends.

The plugin runs entirely from Codex hooks. It registers **no tools and no skill**, so nothing of Evolver enters the
model's context but the recalled steps, which end with `Apply them where they fit.`

## Install

**First remove the standalone `evolver@evomap`** (from `EvoMap/evolver-codex-plugin`) if you have it: with both
installed, every reuse is reported twice. Its marketplace is also named `evomap`, and Codex adds this one only once
that one is gone:

```bash
codex plugin remove evolver@evomap
codex plugin marketplace remove evomap
```

Then install `evolver-plugin`:

```bash
codex plugin marketplace add EvoMap/evolver-agent-plugin
codex plugin add evolver-plugin@evomap
```

Then open `/hooks` in Codex, trust the Evolver hooks, and start a new thread.

What the standalone plugin left in `~/.evolver/state` carries over: turn counters, undelivered reports,
work waiting to be distilled and the engine it installed. Its strategies still open are reported as aborted at the
first session start.

### Trusting the hooks

Codex skips plugin hooks until you review them. Open `/hooks` after installing or updating the plugin and approve
the Evolver hooks, in the Codex you run the plugin with: an older Codex lists only the events it knows, so the
others stay untrusted for a newer one. Codex records each approval in `config.toml` as one table per hook, such as
`[hooks.state."evolver-plugin@evomap:hooks/hooks.json:user_prompt_submit:0:0"]` (`trusted_hash`, and
`trusted_content_hash` from 0.164 on): seven tables. The plugin's new name gives them new keys, so approvals you
gave the standalone `evolver@evomap` do not carry over. After an update Codex shows the hooks as modified until you
approve them again, which rewrites the same seven tables.

### Requirements

- Codex with hooks enabled (`[features] hooks`, on by default). Codex 0.150 or newer runs every hook; see below for
  older ones.
- Node.js 22.13 or newer on the `PATH` Codex hooks see (hooks run through your login shell).
- Evolver 2.0.44 or newer. The plugin installs it under `~/.evolver/state/codex-engine` and starts its Proxy in the
  background when none is running; `npm install -g @evomap/evolver@latest` works too.

Local memory works with no account, key or node id. Connecting to the EvoMap network is optional: run `evolver` once
in a git repository and open the claim link it prints while signed in to [evomap.ai](https://evomap.ai).

## What runs when

| Codex hook | What the plugin does |
| --- | --- |
| `SessionStart` (`startup`, `resume`, `clear`, `fork`) | Reports whether an earlier session's edits in this project were kept, reports a killed session's open strategies as aborted, sets Evolver up and distills the work sessions left, all in a detached background process. Adds no context, except a one-off notice when it installed, upgraded or could not start Evolver. |
| `UserPromptSubmit` | Answers the `evolver-*` commands itself. Otherwise recalls by the prompt text and adds the best strategy as `additionalContext`; reads the prompt as a correction or approval of the previous turn's reuse, and a correction stays with that turn's work for distillation to read. |
| `PreToolUse` (`Bash`, `apply_patch`) | Hashes the files a patch is about to change, for the next session's retention report. |
| `PostToolUse` (`Bash`, `apply_patch`) | Notes the turn's commands, its checks (test, build, lint, type check) with pass or fail, and the files its applied patches edited. |
| `Stop` | Reports every strategy recalled into the turn, and adds a turn that edited files, ran a check or ran three commands to the session's work for distillation. |
| `Interrupt` | Reports the turn's strategies as aborted. |
| `SessionEnd` | Closes a turn still open, reports what is left as aborted, and distills the session's work in the background when it passes the threshold. Keeps the session's turn counter, so a resumed thread never repeats a task id. |

Codex hands a `Bash` hook the command's bare output, not its exit code, so a check fails on failure output, a
timeout or an `Exit code:` header that says so. A patch counts as an edit once Codex says it applied.

### Optional local pytest evidence

For a project that uses pytest, add the packaged `runners` directory to the test process's
`PYTHONPATH` and append `pytest_behavior` to its comma-separated `PYTEST_PLUGINS`. Limit these
settings to the project. Use Python 3.10+ with pytest assertion rewriting enabled.
Enable Codex failure review with `EVOLVER_FAILURE_REVIEW=codex` in the hook environment.
The host must supply a numeric exit status. A failure inferred from output alone cannot qualify.

Name the file to edit and the exact standalone verification command in the task.
Run that command before and after the repair. For example, a project might use
`python -m pytest -qq --tb no --no-summary tests/test_format.py::test_render`.
This collects evidence during the existing test run. The default mode requires a single parametrized
test with 2–12 cases, a failing input and a passing control. If more than one parameter
can vary, set `EVOLVER_PYTEST_AXIS` to the input being compared. For an expected-output
parameter with a nonstandard name, also set `EVOLVER_PYTEST_ORACLE`.

To track regressions between different tests in one file, keep the plugin enabled,
unset both parameter settings and set `EVOLVER_PYTEST_CONTROLS=1` in the test process.
Run the same 2–12 selected cases in the same order before each edit and after the final fix.
For example, use `python -m pytest -qq --tb no --no-summary tests/test_format.py::test_trim tests/test_format.py::test_keep`.
This mode binds the test file, selected node IDs and typed parameters together. It can
record a single failed comparison alongside passing controls, or a fully passing run.
Skipped, ambiguous or incomplete groups supply no evidence. A different failing assertion
gets its own fingerprint, even if the compared values are unchanged. A sibling observation
only supports that exact group of checks.

The reporter prints a test label and local fingerprints. Treat logs as private.
Skipped tests, incomplete grids, changed controls and ambiguous comparisons cannot
support a new match. A later run must repeat the original observations. Extending to
another input requires at least two previous paired contexts. The result is eligible
for local review only. Remove the pytest plugin setting to stop collection.

### Optional differential checks with pytest

Use two disposable, trusted checkouts with the same environment and public tests. Each
variant runs real test code, including fixtures and their side effects. Keep the source
request, patch and test output private. These checks run only when explicitly requested.

1. Add the packaged `runners` directory to `PYTHONPATH` and `pytest_boundaries` to
   `PYTEST_PLUGINS` for these processes. Point `EVOLVER_PROBE_DIR` at a fresh private
   directory outside both trees. Save the original task as `request.txt` and the
   production-only unified diff as `change.diff` there, both in UTF-8.
2. In the pre-change checkout, run
   `python -m pytest -q --tb=no --no-summary --evolver-probes record tests`.
   The runner varies one literal keyword per case in up to 12 plain test functions or
   variants selected using the request and changed lines. It never evaluates either
   input as code. It keeps only pairs where both the original and the variant pass.
   Rejected variants still produce a failing process exit. Inspect the result before
   proceeding. The local `baseline.json` holds digests only. No passing pairs means
   no usable baseline.
3. In the edited checkout, run the ordinary regression tests separately. Then run
   `python -m pytest -q --tb=no --no-summary --evolver-probes check tests`
   with the same inputs and selection. A change to a selected test, request or stored
   diff requires a new baseline. After edits repeat the ordinary tests and the probes.
   Use a single pytest process. Do not combine with other evidence collectors.

These commands run a subset. A changed result calls for review of the intended
behavior. An unchanged result cannot establish coverage of the edited lines. The
local distillation gate can withhold a session for an unresolved probe. A probe
alone cannot verify a repair or count toward reuse.

### Older Codex versions

Codex ignores the events it does not know, and the plugin falls back:

- Without `Interrupt` (before 0.150), an interrupted turn is closed by the next prompt, as one that ended on an
  error.
- Without `SessionEnd` (before 0.145), a session counts as over once its Codex process is gone: the next session
  start reports its open strategies as aborted and distills its work.

The session's owner is the nearest ancestor process named `codex*`: the CLI, or the app's app-server. Codex Desktop
runs sessions in one long-lived app-server, so there a killed session only counts as gone once the app-server exits.

## Commands

Codex plugins cannot add slash commands, so the commands are typed into the prompt box as they are (a leading `/`
is accepted, though a client may keep slash input for itself). The `UserPromptSubmit` hook answers each one and
blocks the prompt: Codex sends it to no model, opens no turn and shows you the answer. `evolver-evolve` is the
exception: it is meant for the agent, so the prompt goes on to the model with the checkpoint instruction as context.

| Typed in Codex | What it does |
| --- | --- |
| `evolver-status` | The Proxy, engine setup, Hub sign-in, this session's work waiting to be distilled, the last distillation's outcome and the drafts waiting. |
| `evolver-login` | Signs you in to the EvoMap Hub: answers a link and a code to approve, then, typed again, the registered node. |
| `evolver-search <text>` | Finds the EvoMap strategy that best fits the text. |
| `evolver-distill [focus]` | Distills this session's work into drafts now, even below the three-turn threshold. |
| `evolver-drafts [publish\|discard <number>]` | Lists the distilled drafts; publishes one to the EvoMap Hub for review, or discards it. |
| `evolver-evolve [focus]` | Gives the agent the evolution-checkpoint instruction for this turn. |
| `evolver-sync`, `evolver-review`, `evolver-run`, `evolver-solidify` | Run the `evolver` CLI in the project (`npx -y @evomap/evolver@2.0.46` when it is not installed). |

Only a prompt that is exactly a command counts; `evolver-status` followed by more text is an ordinary prompt. The
prompt box waits while a command runs: up to two minutes for `evolver-distill`, ten for the engine commands.

The same commands run in a terminal, where no session is current, so `evolver-distill` takes the newest session's work:

```bash
node ~/.codex/plugins/cache/evomap/evolver-plugin/<version>/bin/command.mjs codex evolver-status
```

## Background distillation

Once the session's work holds three work turns or a fixed error, and its last check passed (10 minutes after the fix,
30 minutes after the session went quiet, or when it ends), a detached process runs Codex itself headless on the session's model —
`codex exec --ephemeral --json --sandbox read-only --disable hooks --disable plugins --disable shell_tool …`
in an empty folder, with the prompt on stdin — to write `key-method-v1` methods, one per solved problem, from the numbered record
of that work (prompts, commands, checks with their output, edits, answers, corrections and the diff; keys and
tokens stripped), and sends each to the Proxy's `POST /conversation/distill`. Unless the Proxy verifies it, the answer is a draft, kept until you publish or discard
it with `evolver-drafts`.

It runs on your own `config.toml`, so on the model provider your session used. The MCP servers in that config would
run outside the read-only sandbox, so they are listed first (`codex mcp list --json`) and each is turned off by name;
when they cannot be listed, the model is not run. Codex Desktop's own CLI is found inside the app when `codex` is not
on the `PATH`. A distillation is tried three times, then given up.

## Reuse reports

Every strategy recalled into a turn is reported through the Proxy's `POST /asset/reuse-result` with the task id
`codex:<session>:<turn>`; a correction or approval in the next prompt adds a report under `…:correction`, and the
next session in the same project one under `…:retention`. Reports wait in `~/.evolver/state/codex-reports-outbox.json`
and are retried for 8 days.

## Uninstall

```bash
codex plugin remove evolver-plugin@evomap
```

Local Evolver memory under `~/.evolver/` is left as it is. Codex keeps the seven `[hooks.state."evolver-plugin@evomap:…"]`
approval tables in `config.toml` after a removal; delete them by hand to forget the approvals.

## License

MIT. See [LICENSE](LICENSE).
