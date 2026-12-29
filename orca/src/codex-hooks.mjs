// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { homeOf, notFoundIn, unanswered, unknown } from './cli.mjs';

const INITIALIZE = 1;
const LIST_HOOKS = 2;

function messageOf(line) {
  try {
    return JSON.parse(line) ?? {};
  } catch {
    return {};
  }
}

function listingOf(result) {
  const listings = result?.data;
  if (!Array.isArray(listings) || !listings.every((listing) => Array.isArray(listing?.hooks))) {
    return unknown('codex answered with something other than a hook list.');
  }
  return { ok: true, hooks: listings.flatMap(({ hooks }) => hooks) };
}

/** Every hook Codex knows, with the trust it gives each: `{ ok: true, hooks }`, else as `runCli` answers a failure. */
export function listCodexHooks({ env, timeoutMs }) {
  const home = homeOf(env);
  const child = spawn('codex', ['app-server'], { env, cwd: home, stdio: ['pipe', 'pipe', 'ignore'] });
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle(unanswered('codex')), timeoutMs);
    const settle = (answer) => {
      clearTimeout(timer);
      child.kill();
      resolve(answer);
    };
    const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    child.on('error', (error) => settle(error.code === 'ENOENT' ? notFoundIn(home) : unknown(error.message)));
    child.on('close', () => settle(unknown('codex stopped before it listed its hooks.')));
    child.stdin.on('error', () => {});
    createInterface({ input: child.stdout }).on('line', (line) => {
      const { id, result, error } = messageOf(line);
      if (error) return settle(unknown(String(error.message)));
      if (id === LIST_HOOKS) return settle(listingOf(result));
      if (id !== INITIALIZE) return undefined;
      send({ method: 'initialized' });
      return send({ id: LIST_HOOKS, method: 'hooks/list', params: { cwds: [home] } });
    });
    send({ id: INITIALIZE, method: 'initialize', params: { clientInfo: { name: 'evolver-orca', version: '1' } } });
  });
}
