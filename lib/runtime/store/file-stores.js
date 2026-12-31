// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { offerRefOf } from '../../asset-choice.js';
import { draftSourcesOf } from '../../distill.js';
import { OUTBOX_TTL_MS, withQueued } from '../../report-outbox.js';
import { ABSENT } from '../../retention.js';
import { appendStateLine, readState, readStateLines, removeState, takeStateLines, updateState, withLock, writeState } from './file-lock.js';
import { adoptLegacyIn } from './legacy.js';

// Every store port over files in one directory. Each file carries the agent's name, `<agent>-<kind>`, so no other
// agent's process ever claims, orphans or drains its entries even when two agents share the directory; this is
// the only place those names are written down.

const MAX_DRAIN_ROUNDS = 5;
// A session file holds the turn counter, which a resumed session needs for as long as it may still be resumed.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_LOCK_WAIT_MS = 2_000;
const SESSION_LOCK_RETRY_MS = 20;
const digestOf = (key) => crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);

async function withSessionLock(lock, work, signal, name) {
  const deadline = Date.now() + SESSION_LOCK_WAIT_MS;
  let result;
  for (;;) {
    signal?.throwIfAborted();
    if (await withLock(lock, async () => { result = await work(); })) return result;
    if (Date.now() >= deadline) throw Object.assign(new Error(`Timed out waiting for the ${name} lock. Please retry.`), { code: 'ELOCKED' });
    await delay(SESSION_LOCK_RETRY_MS, undefined, { signal });
  }
}

// A range's turn numbers name it apart from one created again in the same millisecond after its turns were distilled.
export function rangeReferenceOf(sessionId, { at, changedAt, turns }) {
  const sources = turns.map(({ turn, sessionEpoch }) => sessionEpoch === undefined ? turn : [turn, sessionEpoch]);
  return `v2-${crypto.createHash('sha256').update(JSON.stringify([sessionId, at, changedAt, sources])).digest('base64url')}`;
}

export function draftRevisionOf(draft) {
  return crypto.createHash('sha256').update(JSON.stringify(draft)).digest('hex');
}

export function contentHashOf(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return ABSENT;
  }
}

function linesStore(target) {
  return {
    append: async (value) => appendStateLine(target, value),
    read: async () => readStateLines(target),
    take: async () => {
      const { lines, ordered, commit, release } = takeStateLines(target, Date.now(), { requireComplete: true });
      return { lines, ordered, commit: async () => commit(), release };
    },
    clear: async () => removeState(target),
  };
}

function tableStore(target, empty) {
  return {
    read: async () => readState(target, empty),
    update: async (mutate) => updateState(target, empty, mutate),
  };
}

// Ranges live apart from the one-turn candidates an earlier version keeps in its pending file: a session still running
// that version claims every due entry there and, unable to read a range, would count failures until it drops it. What
// that version left behind moves over here once.
function rangeStore(target, legacy) {
  // Under the pending file's own lock, which that version also takes, so none of its writes lands between the read and
  // the clear. A range already here is newer than any candidate it left.
  const adoptLeftovers = () => {
    if (Object.keys(readState(legacy, {})).length === 0) return;
    updateState(legacy, {}, (leftovers) => {
      if (Object.keys(leftovers).length === 0) return undefined;
      updateState(target, {}, (ranges) => ({ ...leftovers, ...ranges }));
      return {};
    });
  };
  return {
    read: async () => {
      adoptLeftovers();
      return readState(target, {});
    },
    update: async (mutate) => {
      adoptLeftovers();
      return updateState(target, {}, mutate);
    },
  };
}

// The candidates offered to an agent, each a file it may open: a sandboxed agent can read this folder though it can
// neither write here nor reach the Proxy.
function offerStoreOf(dir) {
  const fileOf = (assetId) => path.join(dir, `${offerRefOf(assetId)}.md`);
  return {
    save: async (assets) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const { id, text } of assets) {
        const partial = `${fileOf(id)}.${process.pid}.tmp`;
        fs.writeFileSync(partial, `${text}\n`, { mode: 0o600 });
        fs.renameSync(partial, fileOf(id));
      }
      return new Map(assets.map(({ id }) => [id, fileOf(id)]));
    },
    read: async (assetId) => {
      try {
        return fs.readFileSync(fileOf(assetId), 'utf8').trimEnd();
      } catch {
        return '';
      }
    },
    prune: (now) => {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const name of names) {
        try {
          if (now - fs.statSync(path.join(dir, name)).mtimeMs > SESSION_TTL_MS) fs.rmSync(path.join(dir, name), { force: true });
        } catch {
        }
      }
    },
  };
}

export function fileStoresOf({ dir, agent }) {
  const file = (kind, extension = 'json') => path.join(dir, `${agent}-${kind}.${extension}`);
  const sessionFile = (kind, sessionId, extension = 'json') => path.join(dir, `${agent}-${kind}-${digestOf(sessionId)}.${extension}`);
  const sessionPattern = (kind, extension) => new RegExp(`^${agent}-${kind}-[0-9a-f]{16}\\.${extension}$`);
  // Native turn ids can be absent or reused; a failed reader's claims stay in their plugin generation.
  const evidenceFile = (kind, sessionId, scope) => scope
    ? sessionFile(`${kind}-generation`, JSON.stringify([sessionId, scope.sessionEpoch, scope.turn]), 'jsonl')
    : sessionFile(kind, sessionId, 'jsonl');
  const evidencePattern = (kind) => new RegExp(`^${agent}-${kind}(?:-generation)?-[0-9a-f]{16}\\.jsonl(?:(?:\\.order-(?:\\d+|unknown))?\\.\\d+\\.[0-9a-f]{12}\\.taking)?$`);
  const filesOf = (pattern) => {
    try {
      return fs.readdirSync(dir).filter((name) => pattern.test(name)).map((name) => path.join(dir, name));
    } catch {
      return [];
    }
  };
  const stamped = (sessionId, next) => (next === undefined ? undefined : { ...next, sessionId, touchedAt: Date.now() });

  // Drafts outlive session files. Record correction independently of both session pruning and draft cleanup.
  const corrections = path.join(dir, `${agent}-distill-corrections`);
  const correctionName = (sessionId, turn, sessionEpoch) => digestOf(JSON.stringify([sessionId, turn, sessionEpoch]));
  const correctionFile = (...source) => path.join(corrections, correctionName(...source));
  const draftCorrections = {
    withSession: (sessionId, work, signal) =>
      withSessionLock(path.join(corrections, `${digestOf(sessionId)}.lock`), work, signal, 'draft correction'),
    mark: async (sessionId, turn, sessionEpoch) => {
      fs.mkdirSync(corrections, { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(correctionFile(sessionId, turn, sessionEpoch), 'a', 0o600));
    },
    has: async (sessionId, turn, sessionEpoch) => Boolean(fs.statSync(correctionFile(sessionId, turn, sessionEpoch), { throwIfNoEntry: false })),
  };

  // One unreadable or busy session must not stop the others; the first failure is still raised afterwards.
  const eachSession = (visit) => {
    let failure;
    for (const target of filesOf(sessionPattern('session', 'json'))) {
      try {
        visit(target);
      } catch (error) {
        failure ??= error;
      }
    }
    if (failure) throw failure;
  };
  const sessions = {
    withSession: (sessionId, work) => withSessionLock(sessionFile('lifecycle', sessionId, 'lock'), work, undefined, 'session lifecycle'),
    withCandidate: (sessionId, work) => withSessionLock(sessionFile('candidate-write', sessionId, 'lock'), work, undefined, 'turn candidate'),
    read: async (sessionId) => readState(sessionFile('session', sessionId), {}),
    readEach: async (visit) => eachSession((target) => {
      const stored = readState(target, {});
      if (stored.sessionId) visit(stored, stored.sessionId);
    }),
    update: async (sessionId, mutate) => updateState(sessionFile('session', sessionId), {}, (stored) => stamped(sessionId, mutate(stored))),
    updateEach: async (mutate) => eachSession((target) => {
      updateState(target, {}, (stored) => (stored.sessionId ? stamped(stored.sessionId, mutate(stored, stored.sessionId)) : undefined));
    }),
  };

  const notes = {
    append: (sessionId, note, scope) => linesStore(evidenceFile('turn', sessionId, scope)).append(note),
    read: (sessionId, scope) => linesStore(evidenceFile('turn', sessionId, scope)).read(),
    take: async (sessionId, scope) => {
      const { lines, ordered, commit, release } = await linesStore(evidenceFile('turn', sessionId, scope)).take();
      return { notes: lines, ordered, commit, release };
    },
    clear: (sessionId, scope) => linesStore(evidenceFile('turn', sessionId, scope)).clear(),
  };

  const baseline = {
    remember: (sessionId, target, turnId = null, scope) => linesStore(evidenceFile('edits', sessionId, scope)).append({ path: target, before: contentHashOf(target), turnId }),
    take: async (sessionId, turnId = null, scope) => {
      const { lines, ordered, commit, release } = await linesStore(evidenceFile('edits', sessionId, scope)).take();
      const before = new Map();
      const ofTurn = (line) => !line.turnId || !turnId || line.turnId === turnId;
      if (ordered) for (const { path: target, before: hash } of lines.filter(ofTurn)) if (typeof target === 'string' && !before.has(target)) before.set(target, hash);
      return { before, ordered, commit, release };
    },
  };

  const offers = offerStoreOf(path.join(dir, `${agent}-offers`));

  const queuePath = file('reports-queue', 'jsonl');
  const outboxPath = file('reports-outbox');
  const reports = { enqueue: async (entries) => entries.forEach((entry) => appendStateLine(queuePath, entry)) };

  // Hooks only append to the queue; the one process holding the lock owns the outbox. The lock is refreshed after
  // every attempt and only the attempted entries are merged back, so a slow drain never rolls the file back.
  const drainUnderLock = (deliver) => withLock(file('outbox', 'lock'), async (lock) => {
    const attempted = new Set();
    for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
      const { lines: queued, commit } = takeStateLines(queuePath);
      const merged = withQueued(readState(outboxPath, {}), queued, Date.now());
      writeState(outboxPath, merged);
      commit();
      const due = Object.fromEntries(Object.entries(merged).filter(([key]) => !attempted.has(key)));
      for (const key of Object.keys(due)) attempted.add(key);
      const delivered = await deliver(due, lock.refresh);
      const changed = Object.fromEntries(Object.entries(delivered).filter(([key, entry]) => due[key] !== entry));
      writeState(outboxPath, { ...readState(outboxPath, {}), ...changed });
      if (queued.length === 0) return;
    }
  });
  const outbox = {
    some: async (isDue) => Object.values(readState(outboxPath, {})).some(isDue),
    // A drain that finds the lock taken leaves its reports to the holder, which may have read the queue for the last
    // time already: so the holder looks once more after letting go, and drains again what arrived meanwhile.
    drain: async (deliver) => {
      for (let pass = 0; pass < MAX_DRAIN_ROUNDS; pass += 1) {
        if (!(await drainUnderLock(deliver))) return pass > 0;
        if (readStateLines(queuePath).length === 0) return true;
      }
      return true;
    },
  };

  const retentionPath = file('retention-pending', 'jsonl');
  const retention = {
    remember: async ({ sessionId, projectDir, reuses, editedBefore }) => {
      if (reuses.length === 0 || editedBefore.size === 0) return;
      const files = [...editedBefore].map(([target, before]) => ({ path: target, before, after: contentHashOf(target) }));
      appendStateLine(retentionPath, { sessionId, projectDir, reuses, files, atMs: Date.now() });
    },
    takeDue: async ({ sessionId, projectDir }) => {
      const now = Date.now();
      const { lines, commit } = takeStateLines(retentionPath, now);
      const live = lines.filter((entry) => now - entry.atMs <= OUTBOX_TTL_MS);
      const isDue = (entry) => entry.projectDir === projectDir && entry.sessionId !== sessionId;
      for (const entry of live.filter((candidate) => !isDue(candidate))) appendStateLine(retentionPath, entry);
      const due = live.filter(isDue).map((entry) => ({ ...entry, files: entry.files.map((file) => ({ ...file, now: contentHashOf(file.path) })) }));
      return { due, commit: async () => commit() };
    },
  };

  // A marker outlives its session file for as long as a saved draft of that turn may still be published.
  const pruneCorrections = (now) => {
    let saved, names;
    try {
      saved = readState(file('distill-drafts'), []);
      names = fs.readdirSync(corrections);
    } catch {
      return;
    }
    if (!Array.isArray(saved)) return;
    const kept = new Set(saved.flatMap((draft) => draftSourcesOf(draft).map(({ turn, sessionEpoch }) => correctionName(draft.sessionId, turn, sessionEpoch))));
    for (const name of names.filter((entry) => /^[0-9a-f]{16}$/.test(entry) && !kept.has(entry))) {
      const target = path.join(corrections, name);
      try {
        if (now - fs.statSync(target).mtimeMs > SESSION_TTL_MS) fs.rmSync(target, { force: true });
      } catch {
      }
    }
  };

  const prune = (now = Date.now()) => {
    const lifetimes = [[sessionPattern('session', 'json'), SESSION_TTL_MS], [evidencePattern('turn'), OUTBOX_TTL_MS], [evidencePattern('edits'), OUTBOX_TTL_MS]];
    for (const [pattern, ttlMs] of lifetimes) {
      for (const target of filesOf(pattern)) {
        try {
          if (now - fs.statSync(target).mtimeMs > ttlMs) fs.rmSync(target, { force: true });
        } catch {
        }
      }
    }
    pruneCorrections(now);
    offers.prune(now);
  };

  const adoptLegacy = (declarations) => adoptLegacyIn({
    dir,
    agent,
    marker: file('legacy-adopted'),
    retentionFile: retentionPath,
    updateSession: (sessionId, mutate) => updateState(sessionFile('session', sessionId), {}, (stored) => stamped(sessionId, mutate(stored))),
  }, declarations);

  return {
    adoptLegacy,
    sessions,
    notes,
    baseline,
    candidates: { ...rangeStore(file('distill-ranges'), file('distill-pending')), referenceOf: rangeReferenceOf },
    drafts: { ...tableStore(file('distill-drafts'), []), revisionOf: draftRevisionOf },
    outcomes: tableStore(file('distill-outcomes'), []),
    corpus: tableStore(file('distill-corpus'), []),
    draftCorrections,
    reports,
    outbox,
    retention,
    engineState: { ...tableStore(file('engine'), null), readNow: () => readState(file('engine'), null) },
    engineAnnounced: tableStore(file('engine-announced'), {}),
    engineLock: file('engine', 'lock'),
    agentRelease: file('agent-release'),
    distillWaiter: file('distill-waiter'),
    offers,
    folder: (kind) => path.join(dir, `${agent}-${kind}`),
    prune,
  };
}
