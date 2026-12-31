# Evolver for Pi CLI

This experimental resident extension targets `@earendil-works/pi-coding-agent` (`pi`) on Windows. The packed
extension was tested with Pi 1.12.0.

```powershell
node scripts/pack.mjs pi dist/pi
$bundle = (Resolve-Path dist/pi).Path
pi install "$bundle"
```

Start a new Pi session after installing. Pi loads the local bundle from its resolved path. To update, close Pi,
pack to the same directory and start Pi again. Run `pi remove "$bundle"` with the same installed path to remove
the extension and keep Evolver's local state.

Evolver stores its state in `<agent-dir>/evolver-plugin`. For a disposable profile, set `PI_CODING_AGENT_DIR` to
an absolute directory before installing and starting Pi. The default agent directory is `~/.pi/agent`.

Recipe guidance is added to model requests for the current prompt through Pi's context hook.
For verification, run tests in a separate foreground call to Pi's built-in `bash` or `powershell` tool.
Evolver checks the native exit code for that call and waits for `agent_settled` before recording the verdict.
An aborted turn creates neither a reuse report nor a candidate, even if a test already passed.

With Pi's default keybindings, Esc cancels the active turn and keeps Pi open. Ctrl-C once clears the editor.
Pressing Ctrl-C twice in quick succession cancels the active turn and exits Pi.

After a verified passing turn, run **`/evolver-distill [focus]`** in the same Pi session and **`/evolver-drafts`**
to list the resulting private draft. Evolver uses the Proxy's draft response with storage and publishing disabled
for the request. Use `EVOLVER_AUTO_DISTILL=off` to limit distillation to the command. For a private acceptance
profile, keep `EVOLVER_AUTO_PUBLISH=off` as well.

Distillation supports direct OpenAI Chat Completions and Responses routes that resolve an explicit API key
through Pi. Evolver binds the provider, endpoint, model, thinking level and effective credentials from the
verified turn. Completion shares that route while using its own prompt, no tools and no conversation history.
Select a provider-supported thinking level in Pi before collecting work; distillation uses the same level.
An account or route change blocks distillation and preserves the candidate. Keep Pi open while you distill:
the in-memory binding is lost on restart, reload or session switch. Start a new session to collect evidence
for a different route. OAuth, virtual models, custom transports and extensions that rewrite request
authentication are outside the supported configuration.
