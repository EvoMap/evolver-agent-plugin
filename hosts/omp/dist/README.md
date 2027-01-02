# Evolver for Oh My Pi

This experimental extension provides Recipe recall, verified reuse reports and local learning candidates
for text prompts in Oh My Pi 19.9.1.
It requires a running Evolver Proxy. Use Node.js 22.13 or newer to pack the extension.

```powershell
node scripts/pack.mjs omp dist/omp
omp -e ./dist/omp
```

Launch Oh My Pi with the extension when starting or resuming a session. The adapter sends the current prompt
to the configured Evolver Proxy after filtering recognized credentials. It adds the matching strategy to the current
prompt's model requests, including requests after a tool call. The strategy stays out of the saved session history.
Set `EVOLVER_RECALL=off` before launch to disable recall.

Verification uses the result of a built-in Bash test command, matched by tool call ID. If a later tool can
change the checkout, run the test again. Evolver records verification only for a completed turn with a
matching Oh My Pi stop event. An interrupted turn does not create reuse reports or candidates.

Run `/evolver-distill` to create a draft locally and `/evolver-drafts` to list drafts. Distillation currently
requires the built-in OpenAI Chat Completions transport with a native stored API key, without OAuth,
custom headers or provider-specific routing. Run the command before leaving the current Oh My Pi
session. Evolver checks that the model, endpoint, and stored credential match the completed turn. If it
cannot confirm that route, the candidate remains available for inspection. This extension does not
publish drafts.
