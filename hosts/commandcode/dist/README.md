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

Reuse reporting, candidate creation, distillation and publication are disabled.
