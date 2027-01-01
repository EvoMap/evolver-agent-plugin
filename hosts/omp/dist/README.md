# Evolver for Oh My Pi

This experimental extension provides Recipe and strategy recall for text prompts in Oh My Pi 19.9.1.
It requires a running Evolver Proxy. Use Node.js 22.13 or newer to pack the extension.

```powershell
node scripts/pack.mjs omp dist/omp
omp -e ./dist/omp
```

Launch Oh My Pi with the extension when starting or resuming a session. The adapter sends the current prompt
to the configured Evolver Proxy after filtering recognized credentials. It adds the matching strategy to the current
prompt's model requests, including requests after a tool call. The strategy stays out of the saved session history.
Set `EVOLVER_RECALL=off` before launch to disable recall.

Reuse reporting, candidate creation, distillation and publication are disabled.
