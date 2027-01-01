// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { runBackgroundTasks } from '../../app/background.js';
import { createDriver } from '../../agent/driver.js';
import { RESIDENT, environmentFor } from '../../runtime/environment.js';
import { transcripts } from '../../runtime/transcripts.js';

export { commandCatalog, hostCommandCatalog } from '../../agent/commands.js';
export { isHeadlessRun } from '../../runtime/headless.js';
export { processStartTime } from '../../runtime/process/owner.js';
export { runProcess } from '../../runtime/process/spawn.js';

/** The prompt the agent answers for a command that is one, such as `evolver-evolve`, for hosts that register prompts. */
export { EVOLVE_PROMPT } from '../../app/commands/evolve.js';

/**
 * The channel of a host that loads the plugin into its own process. The host's entry calls `handle(hostEvent,
 * payload)` from its callbacks and applies the answer itself; background work runs in this process. `overrides`
 * passes ports only the host can build, such as an SDK-backed `model`. `close()` is for the host's shutdown: it takes
 * no more background work, so the session ends raised after it only write. `idle()` resolves once background work
 * scheduled so far is done.
 */
export function createPluginChannel({ profile, env = process.env, overrides = {} }) {
  const { ports } = environmentFor({ profile, env, lifetime: RESIDENT, runBackground: runBackgroundTasks, overrides });
  const driver = createDriver({ profile, ports, transcripts, env, lifetime: RESIDENT });
  return {
    handle: driver.handle,
    close: () => ports.scheduler.stop?.(),
    idle: () => ports.scheduler.idle?.() ?? Promise.resolve(),
  };
}
