# Evolver for Kilo Code CLI

The adapter provides Recipe recall for text prompts in Kilo Code CLI 7.11.3 on Windows.
It adds the recalled context to the active prompt's model requests and keeps it out of the saved conversation.
The loopback CLI also records verified work and supports private drafts through an explicit handoff.

## Install from a local build

Build the bundle from a checkout with Node.js 22.13+.

```sh
node scripts/pack.mjs kilo dist/kilo
```

Add the absolute `file:` URI of the packed `server.mjs` to the `plugin` array in your project's `kilo.json` or
user configuration at `~/.config/kilo/kilo.json`. Keep any existing entries in that array.

```json
{
  "plugin": ["file:///C:/tools/evolver-agent-plugin/dist/kilo/server.mjs"]
}
```

Use the URI for your own unpacked bundle and keep its folder intact. Restart Kilo with the Evolver Proxy running.
If the Proxy returns no Recipe or is unavailable, Kilo sends the prompt without added recall context.

To uninstall, remove the bundle's URI from the `plugin` array and restart Kilo.
See [Kilo's plugin configuration](https://kilo.ai/docs/automate/extending/plugins#use-a-plugin) for config locations.

## Install from Git

Once the release branch includes the Kilo bundle, add it to the project with:

```sh
kilo plugin "git:github.com/EvoMap/evolver-agent-plugin@release#dist/kilo"
```

Use a released version tag in place of `release` to pin the bundle. The Git installer resolves the
server entry from the packed `package.json`.

## Verified work and private drafts

Start Kilo with a loopback listener to receive its native terminal events.

```powershell
kilo --hostname 127.0.0.1 --port 4096
```

Run a supported verification command through Kilo's built-in Bash tool in the current workspace. The adapter
checks the native exit code and matching assistant message after Kilo confirms completion. An interrupted,
superseded, or unverified turn produces no new report or candidate. A later or overlapping tool change
requires a fresh check. Use trusted Kilo extensions. The adapter refuses evidence when custom tools shadow Bash.

Run the packed command from a terminal using the same Evolver profile. Set `EVOLVER_SESSION_ID` to select
a specific Kilo session. Without it, the command selects the newest candidate.

```powershell
node dist/kilo/bin/command.mjs kilo evolver-distill
Get-Content -Raw method.json | node dist/kilo/bin/command.mjs kilo evolver-distill --post <draft-reference>
node dist/kilo/bin/command.mjs kilo evolver-drafts
```

The first command prints a prompt and a draft reference. Choose where to answer the prompt and save its JSON as
`method.json`. Use the reference from the first command. The second command saves a private draft with
Proxy persistence and publishing disabled.

Kilo's plugin interface does not prove the active provider account for an automatic completion. This adapter
uses only the explicit draft handoff. Embedded operation (including `--mini`) continues to provide recall
when the native terminal event stream is unavailable.
