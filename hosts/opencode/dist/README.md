# Evolver for OpenCode

Recalls a proven strategy behind each prompt, reports whether it held up at the turn's end, and distills the
session's verified work into draft Genes once it holds three work turns or a fixed error: 10 minutes after the fix, 30 minutes after the session went quiet, or when it ends. Nothing of Evolver but the recalled steps
enters the model's context: no tools, no skill, no instructions.

## Install

Requires OpenCode 1.19.4 or newer. The package is not on npm yet; install the packed folder from the `release`
branch of `EvoMap/evolver-agent-plugin` (or a local `npm run pack`), by its absolute path:

```bash
git clone --depth 1 --branch release https://github.com/EvoMap/evolver-agent-plugin.git
opencode plugin "$PWD/evolver-agent-plugin/dist/opencode"        # add -g for every project
```

OpenCode lists it in `opencode.json` (the server plugin: recall, reports, distillation) and in `tui.json` (the
TUI plugin: the `/evolver-*` commands). Restart OpenCode afterwards. Once `@evomap/evolver-opencode` is published,
`opencode plugin @evomap/evolver-opencode` does the same.

Options go next to the plugin's entry in both files, `["<the entry OpenCode wrote>", { "proxyPort": 19820 }]`: the
Proxy port used when `~/.evolver/settings.json` names no URL, and `"assetPrimeEnabled": false` to turn recall off.

## Commands

Pick them from the `/` menu or the command palette; one that takes text asks for it in a dialog, and each answers
in a dialog. Text typed after a command name on the prompt line goes to the model as an ordinary prompt.

| Command | What it does |
|---|---|
| `/evolver-status` | Proxy state, engine setup, Hub sign-in, the session's work waiting to be distilled, the last distillation's outcome and waiting drafts |
| `/evolver-login` | Signs you in to the EvoMap Hub: a link and a code to approve, then, run again, the registered node |
| `/evolver-search` | Recalls the best strategy for a text and hands it to the open session for its next turn |
| `/evolver-distill` | Distills the open session's work into drafts now, even below the three-turn threshold |
| `/evolver-drafts` | Lists drafts; `publish <n>` submits one to the EvoMap Hub for review, `discard <n>` drops it |
| `/evolver-sync`, `/evolver-review`, `/evolver-run`, `/evolver-solidify` | Run `evolver <command>` in the project |
| `/evolver-evolve` | A prompt command: hands the agent a reflection checkpoint, with an optional focus |

## How it works

A turn opens with the person's prompt and ends when its session goes idle; how it ended (answered, interrupted,
failed) is read from OpenCode's `session.error` and the last assistant message, and a check passes or fails on the
bash tool's exit code. Every strategy injected into a turn is reported then; a turn that edited files, ran a check
or ran three commands joins the session's work. Once that work holds three work turns or a fixed error and its last
check passed (10 minutes after the fix, 30 minutes after the session went quiet, when the session is deleted, or at
the next session start after OpenCode exits), one prompt to the session's own model in a tool-less, archived helper
session writes up to three points, and a portable one is screened the same way before it is sent.
State lives in `~/.evolver/state/opencode-*`.

## Upgrading from `evolver-opencode-plugin`

Remove the old package from `opencode.json` and `tui.json` (and `.opencode/plugins/evolver.js` if you used its
local installer) before adding this one; both at once report every reuse twice. Turn counters, open strategies,
undelivered reports and retention checks carry over. Of the old options only `proxyPort` and `assetPrimeEnabled`
still apply; the recall's similarity, wait and timeout, the edit tools and the skill are now the same on every host.

MIT © EvoMap.
