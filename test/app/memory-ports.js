// In-memory ports: the use cases run against these without a filesystem, a process or a network.

import { draftRevisionOf, rangeReferenceOf } from '../../lib/runtime/store/file-stores.js';
import { recipeSearchAnswer } from '../helpers/recipe-search.js';

export const ASSET = {
  asset_id: 'sha256:' + 'a'.repeat(64),
  short_title: 'Fix flaky Redis connection retries',
  summary: 'Stabilise redis connection retries in tests',
  signals_match: ['redis', 'connection', 'retries', 'flaky'],
  strategy: [
    'Set `maxRetriesPerRequest` to null in lib/redis.js',
    'Run npm test to confirm the suite passes',
    'Wrap the client in a singleton factory module',
    'Close the connection in the global teardown hook',
  ],
};

export const PROMPT = 'fix the flaky redis connection retries in our tests';

/**
 * The assets a Hub would answer a text recall with: those whose signals the text names. The plugin keeps whatever the
 * Hub answers, so a fake that answered every recall with every asset would inject into any prompt.
 */
export function recalledFor(assets, body) {
  const text = String(body?.text ?? '').toLowerCase();
  return assets.filter((asset) => !Array.isArray(asset.signals_match) || asset.signals_match.some((signal) => text.includes(signal)));
}

export const RECIPE = {
  id: 'rcp_redis',
  title: 'Stabilise flaky redis connection retries',
  description: 'redis connection retries in tests',
  steps: [{ asset_id: 'sha256:step2', position: 2 }, { asset_id: 'sha256:step1', position: 1 }],
};

export const RECIPE_STEPS = [
  { asset_id: 'sha256:step1', short_title: 'Unbound redis retries', strategy: ['Set `maxRetriesPerRequest` to null in lib/redis.js', 'Run npm test to confirm the suite passes'] },
  { asset_id: 'sha256:step2', short_title: 'Close the redis client', strategy: ['Close the connection in the global teardown hook'] },
];

const table = (empty) => {
  let value = structuredClone(empty);
  return {
    read: async () => structuredClone(value),
    update: async (mutate) => {
      const next = mutate(structuredClone(value));
      if (next !== undefined) value = next;
      return next;
    },
  };
};

const lines = () => {
  const byKey = new Map();
  return {
    append: async (key, line) => byKey.set(key, [...(byKey.get(key) ?? []), line]),
    read: async (key) => byKey.get(key) ?? [],
    take: async (key) => {
      const taken = byKey.get(key) ?? [];
      byKey.delete(key);
      const release = () => byKey.set(key, [...taken, ...(byKey.get(key) ?? [])]);
      return { lines: taken, commit: async () => {}, release };
    },
    clear: async (key) => byKey.delete(key),
  };
};

export function memoryPorts({ assets = [ASSET], recipes = [], stepAssets = [], distillAnswer = null, model = null, owner = 4242, gone = new Set(), now = 1_000_000, project = null, heads = [], status = { running: true } } = {}) {
  const sessions = new Map();
  const draftCorrections = new Set();
  const notes = lines();
  const edits = lines();
  const evidenceKey = (id, scope) => scope ? `generation:${JSON.stringify([id, scope.sessionEpoch, scope.turn])}` : `session:${id}`;
  const requests = [];
  const queued = [];
  const scheduled = [];
  const wakeUps = [];
  const retained = [];
  const offered = new Map();
  const snapshotBases = [];
  const snapshotDirs = [];
  let time = now;
  const ports = {
    identity: { agent: 'testagent', label: 'Test Agent' },
    sessions: {
      withSession: async (_id, work) => work(),
      withCandidate: async (_id, work) => work(),
      read: async (id) => structuredClone(sessions.get(id) ?? {}),
      readEach: async (visit) => {
        for (const [id, stored] of sessions) visit(structuredClone(stored), id);
      },
      update: async (id, mutate) => {
        const next = mutate(structuredClone(sessions.get(id) ?? {}));
        if (next !== undefined) sessions.set(id, { ...next, sessionId: id });
        return next;
      },
      updateEach: async (mutate) => {
        for (const [id, stored] of sessions) {
          const next = mutate(structuredClone(stored), id);
          if (next !== undefined) sessions.set(id, { ...next, sessionId: id });
        }
      },
    },
    notes: {
      append: (id, note, scope) => notes.append(evidenceKey(id, scope), note),
      read: (id, scope) => notes.read(evidenceKey(id, scope)),
      take: async (id, scope) => {
        const { lines: taken, commit, release } = await notes.take(evidenceKey(id, scope));
        return { notes: taken, commit, release };
      },
      clear: (id, scope) => notes.clear(evidenceKey(id, scope)),
    },
    baseline: {
      remember: (id, file, turnId = null, scope) => edits.append(evidenceKey(id, scope), { file, before: `hash-of-${file}`, turnId }),
      take: async (id, turnId = null, scope) => {
        const { lines: taken, commit } = await edits.take(evidenceKey(id, scope));
        const ofTurn = (line) => !line.turnId || !turnId || line.turnId === turnId;
        return { before: new Map(taken.filter(ofTurn).map(({ file, before }) => [file, before])), commit };
      },
    },
    candidates: { ...table({}), referenceOf: rangeReferenceOf },
    drafts: { ...table([]), revisionOf: draftRevisionOf },
    outcomes: table([]),
    corpus: table([]),
    draftCorrections: {
      withSession: async (_id, work) => work(),
      mark: async (id, turn, epoch) => { draftCorrections.add(JSON.stringify([id, turn, epoch])); },
      has: async (id, turn, epoch) => draftCorrections.has(JSON.stringify([id, turn, epoch])),
    },
    reports: { enqueue: async (entries) => queued.push(...entries) },
    outbox: { some: async () => false, drain: async () => true },
    retention: {
      remember: async (entry) => retained.push(entry),
      takeDue: async () => ({ due: [], commit: async () => {} }),
    },
    proxy: {
      request: async (method, path, body) => {
        requests.push({ method, path, body });
        if (path === '/proxy/status') return { ok: true, data: status };
        if (path === '/recipe/search') return { ok: true, data: recipeSearchAnswer(typeof recipes === 'function' ? recipes(body) : recipes, body) };
        if (path === '/asset/fetch' && body?.asset_ids) return { ok: true, data: { assets: stepAssets.filter((asset) => body.asset_ids.includes(asset.asset_id)) } };
        if (path === '/asset/fetch') return { ok: true, data: { assets: recalledFor(assets, body) } };
        if (path === '/conversation/distill') return { ok: true, data: distillAnswer };
        return { ok: true, data: { recorded: true } };
      },
    },
    model,
    offers: {
      by: 'file',
      save: async (saved) => { for (const { id, text } of saved) offered.set(id, text); return new Map(saved.map(({ id }) => [id, `/state/offers/${id}.md`])); },
      read: async (id) => offered.get(id) ?? '',
    },
    owner: { current: () => owner, self: () => 7, isGone: (pid) => gone.has(pid) },
    project: {
      snapshot: async (dir, { base = null } = {}) => { snapshotBases.push(base); snapshotDirs.push(dir); return project; },
      head: async () => (heads.length > 0 ? { root: '/proj', head: heads.shift() } : null),
    },
    scheduler: { schedule: (tasks) => scheduled.push(...tasks), wakeAt: (at, tasks) => wakeUps.push({ at, tasks }) },
    clock: { now: () => time, sleep: async (ms) => { await new Promise((resolve) => setImmediate(resolve)); time += ms; } },
    client: { versions: () => ({ agent: 'test', agentVersion: null, plugin: '@evomap/evolver-agent-plugin', pluginVersion: null }), rememberAgentVersion: () => {} },
    engine: {
      needsSetup: async () => false, setUp: async () => {}, retryNow: async () => {}, outcome: async () => null, takeUnannounced: async () => null,
      current: async () => ({ installed: null, proxy: null }),
    },
    ledger: { load: async () => {}, record: async () => true },
    cli: { run: async (args, { cwd } = {}) => ({ ok: true, text: `ran ${args.join(' ')}${cwd ? ` in ${cwd}` : ''}` }) },
    signIn: { latest: async () => null, joinOrStart: async () => null, forget: async () => {} },
  };
  return { ports, requests, queued, scheduled, wakeUps, retained, sessions, snapshotBases, snapshotDirs, advance: (ms) => { time += ms; } };
}
