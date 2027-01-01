// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { loadReuseLedger, recordReuseLocally } from '../local-ledger.js';
import { evolverCliOf } from './cli-executor.js';
import { clientOf } from './client.js';
import { commandJobsOf } from './command-jobs.js';
import { desktopEngineOf, desktopHomeOf } from './engine/desktop.js';
import { enginePortOf } from './engine/job.js';
import { distillModelsReaderOf } from './evolver-settings.js';
import { hubSignInOf, signInFilesOf } from './hub-login.js';
import { detachedScheduler, waitForWakeUp } from './lifetime/ephemeral.js';
import { inProcessScheduler } from './lifetime/resident.js';
import { threadedLedger } from './ledger-thread.js';
import { modelRunnerOf } from './model-executor.js';
import { ownerProbeOf } from './process/owner.js';
import { projectSnapshotOf } from './project.js';
import { proxyFetchOf, runningProxy } from './proxy.js';
import { monitorTurn } from './turn-monitor.js';
import { orcaSettingsOf, settingsOf } from './settings.js';
import { recordReaderOf } from './records.js';
import { fileStoresOf } from './store/file-stores.js';

export const EPHEMERAL = 'ephemeral';
export const RESIDENT = 'resident';

const clock = Object.freeze({ now: () => Date.now(), sleep: (ms, signal) => new Promise(resolve => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
  if (signal?.aborted) done();
}) });

/**
 * Builds the ports for one agent in one execution environment: the only place execution differences are decided.
 * `lifetime` is EPHEMERAL for a process per hook event, RESIDENT for a plugin or server that stays up.
 * `runBackground(ports, tasks)` is the use case that background work runs; it is passed in so the runtime never
 * depends on the use cases. Returns the ports, `runTasks(tasks)`, which a worker process calls directly, and
 * `waitForWakeUp(at)`, which a worker started as a wake-up awaits first.
 */
export function environmentFor({ profile, env = process.env, lifetime, runBackground, overrides = {}, onWorkerLaunchFailure }) {
  const stateDir = profile.stateDir(env);
  const stores = fileStoresOf({ dir: stateDir, agent: profile.name });
  const settings = settingsOf(env, profile.settingsFile?.(env));
  stores.adoptLegacy(profile.legacy);
  const client = clientOf({ agent: profile.name, releaseFile: stores.agentRelease });
  const desktopEngine = profile.useDesktopEngine ? () => desktopEngineOf(desktopHomeOf(env)) : undefined;
  const proxyOptions = { closeConnection: lifetime === EPHEMERAL && Boolean(profile.drainWindowsHandles), clientHeaders: client.headers };
  const request = proxyFetchOf(env, { ...proxyOptions, desktopEngine, desktopProof: () => stores.engineState.readNow()?.desktopProof });
  const ports = {
    identity: { agent: profile.name, label: profile.label },
    persistDistillationInProxy: profile.persistDistillationInProxy !== false,
    client,
    sessions: stores.sessions,
    notes: stores.notes,
    baseline: stores.baseline,
    candidates: stores.candidates,
    drafts: stores.drafts,
    outcomes: stores.outcomes,
    corpus: stores.corpus,
    draftCorrections: stores.draftCorrections,
    reports: stores.reports,
    outbox: stores.outbox,
    retention: stores.retention,
    offers: { by: profile.offersBy, ...stores.offers },
    proxy: { request },
    model: modelRunnerOf(profile.model, env),
    distillModels: distillModelsReaderOf(env, profile.name, { desktopPaths: () => Boolean(desktopEngine?.()) }),
    modelRecord: recordReaderOf(profile.modelRecord, env),
    turnStatus: recordReaderOf(profile.turnEnd.statusRecord, env),
    confirmTurnCompletion: profile.turnEnd.statusRecord?.confirmCompletion === true,
    owner: ownerProbeOf(profile.owner, { windowsAncestry: profile.windowsAncestry }),
    project: projectSnapshotOf(env),
    clock,
    engine: enginePortOf(stores, { env, runningProxy: () => runningProxy({ env, ...proxyOptions, desktopEngine }), clientEnv: client.env, desktopEngine }),
    ledger: lifetime === RESIDENT ? threadedLedger({ enginePrefix: stores.folder('engine') }) : {
      load: () => loadReuseLedger({ enginePrefix: stores.folder('engine') }),
      record: (entry) => recordReuseLocally(entry, { enginePrefix: stores.folder('engine') }),
    },
    cli: evolverCliOf({ enginePrefix: stores.folder('engine'), env: desktopEngine ? env : undefined, clientEnv: client.env, desktopEngine }),
    signIn: hubSignInOf({ files: signInFilesOf(env), enginePrefix: stores.folder('engine'), desktopEngine, env }),
    get settings() {
      if (!profile.managedInOrca) return settings;
      const orca = orcaSettingsOf(env, profile.name, stateDir);
      if (!orca) return settings;
      if (settings.distillFallbackModels && !orca.distillFallbackModels && !orca.error) orca.distillFallbackModels = settings.distillFallbackModels;
      return orca;
    },
    ...overrides,
  };
  if (profile.turnEnd.modelOf) ports.modelForTurn ??= (sessionId, opened) =>
    profile.turnEnd.modelOf(ports.modelRecord?.(sessionId, opened.turnId), opened.turnStart, ports.model?.configStamp?.());
  if (profile.commands.background) ports.commandJobs ??= commandJobsOf({ dir: stores.folder('commands'), agent: profile.name, env, accepts: profile.commands.background });
  if (ports.turnStatus) ports.turnMonitor ??= (at, onClosed) =>
    monitorTurn(ports, at, onClosed, { dir: stores.folder('turn-monitors') });
  const runTasks = async (tasks) => {
    stores.prune();
    return runBackground(ports, tasks);
  };
  const waiterFile = stores.distillWaiter;
  ports.scheduler ??= lifetime === RESIDENT
    ? inProcessScheduler(runTasks)
    : detachedScheduler(profile.name, env, waiterFile, {
      windowsIdentity: profile.windowsAncestry, isolateWindowsHandles: profile.isolateWindowsHandles, onLaunchFailure: onWorkerLaunchFailure,
    });
  return { ports, runTasks, waitForWakeUp: (at) => waitForWakeUp(at, { waiterFile, clock }) };
}
