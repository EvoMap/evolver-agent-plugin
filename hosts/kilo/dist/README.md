# Evolver for Kilo Code CLI

The adapter provides Recipe recall for text prompts in Kilo Code CLI 7.11.3 on Windows.
It adds the recalled context to the active prompt's model requests and keeps it out of the saved conversation.
Reuse reporting, candidate creation and distillation are disabled.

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
