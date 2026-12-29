import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { pack } from '../../scripts/pack.mjs';

const CODEX_APP_SERVER = `
import { createInterface } from 'node:readline';
const answers = { initialize: {}, 'hooks/list': { data: [{ hooks: HOOKS }] } };
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ id, result: answers[method] }));
}
`;

const quoted = (path) => `'${path}'`;

/**
 * A scratch PATH that holds `node` and only the agent CLIs a test gives it, as real executables, so nothing the
 * developer has installed is ever asked.
 */
export function fakeMachine(t, { home }) {
  const root = mkdtempSync(join(tmpdir(), 'evolver-orca-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const executable = (name, command) => writeFileSync(join(bin, name), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 });
  const script = (name, source) => {
    const file = join(root, `${name}.mjs`);
    writeFileSync(file, source);
    executable(name, `${quoted(process.execPath)} ${quoted(file)}`);
  };
  executable('node', quoted(process.execPath));
  return {
    env: { PATH: bin, HOME: home },
    root,
    script,
    lists: (cli, plugins) => script(cli, `console.log(${JSON.stringify(JSON.stringify(plugins))});`),
    codexHooks: (hooks) => script('codex', CODEX_APP_SERVER.replace('HOOKS', JSON.stringify(hooks))),
    packed: (host) => {
      const folder = join(root, 'plugins', host);
      pack(host, folder, { version: '1.2.3' });
      return folder;
    },
  };
}
