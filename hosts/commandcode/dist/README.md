# Evolver for Command Code

This mod provides Recipe and strategy recall for text prompts submitted while Command Code 1.100.4 is idle.
Use Node.js 22.13 or newer to pack the mod and start Evolver Proxy before launching Command Code.

```powershell
node scripts/pack.mjs commandcode dist/commandcode
cmdc --mod ./dist/commandcode/hosts/commandcode/dist/evolver.ts
```

Run `cmdc mods add -g ./dist/commandcode` to load the local bundle in future sessions.
Keep the packed folder intact and in place. To remove the global registration, run
`cmdc mods remove -g "C:\path\to\dist\commandcode"` with the actual absolute bundle path from a directory outside
a Command Code project. A project using the same bundle can take precedence during removal, even with `-g`.

Use the native session resume command with the mod loaded to recall for the next prompt in a saved session.

The mod filters recognized credentials from the current prompt before requesting recall from Evolver Proxy.
The mod adds recalled context only to that prompt's model requests, including requests after a tool call.
Saved messages are left intact. Set `EVOLVER_RECALL=off` before launch to disable recall.

By default the mod provides recall only.

## Experimental verification

In an isolated profile with a mock Evolver Proxy, set `EVOLVER_COMMAND_CODE_TEST_FILES` before launch to a
JSON array of approved project-relative Node test files, for example `["test/retry.test.cjs"]`. This exposes
`evolver_verify` on Command Code 1.100.4. It takes `{ "testFile": "test/retry.test.cjs" }` and runs that file
with the host's Node executable under the host's normal tool permissions. It inherits a limited child
environment. Select trusted test files because Node tests execute project code with the user's privileges.

Use a dedicated turn with one verification. The Mod API's before and after hooks match that call by
`toolCallId`. The mod records reuse and candidate evidence once Command Code emits an uninterrupted
`run_end`. Esc before that event, an unmatched result, or another tool call leaves the turn unverified.
Automatic distillation and publishing are disabled.

## Create a private draft

After a passing verified turn, run `/evolver-distill` in the same Command Code session. It prints a draft
prompt, a range reference, and the session ID. Review the prompt before submitting it to the same session.
Keep the same model and provider account. The mod does not make another model request on its own.

Save Command Code's JSON answer to a file, then run the following from the project directory. Use the bundle
path, range reference, and session ID from your run.

```powershell
$bundle = 'C:\path\to\dist\commandcode'
$env:EVOLVER_SESSION_ID = '<printed session ID>'
$rangeReference = '<printed range reference>'
Get-Content -Raw ./method.json | node "$bundle/bin/command.mjs" commandcode evolver-distill --post $rangeReference
node "$bundle/bin/command.mjs" commandcode evolver-drafts
```

The reference binds the JSON to the original verified work. The request asks the Proxy for a private preview.
If the Proxy cannot honor that request, Evolver does not record a private draft and retains the candidate.
