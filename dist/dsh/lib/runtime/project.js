// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { copyFile, mkdtemp, realpath, rm, stat, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DIFF_OMITTED, diffFieldsOf } from '../distill/project-diff.js';
import { runProcess } from './process/spawn.js';

// A turn's end waits for this at most; a diff that takes longer is left out.
const SNAPSHOT_TIMEOUT_MS = 1_000;

// Quoted paths keep every file name ASCII whatever its bytes, so the diff survives as a JSON string. The diff is
// taken against the commit resolved once, so a commit made meanwhile cannot pair one HEAD with another's diff. A
// submodule always shows as its commit line, whatever the person's config hides, so its changes are seen.
const diffArgsOf = (head) => ['-c', 'core.quotePath=on', 'diff', head, '--binary', '--no-color', '--no-ext-diff', '--no-textconv',
  '--submodule=short', '--ignore-submodules=none', '--src-prefix=a/', '--dst-prefix=b/'];

async function git(args, { cwd, env, signal, encoding }) {
  const result = await runProcess('git', args, { cwd, env, signal, encoding });
  return result.code === 0 ? result.stdout : null;
}

const COMMIT = /^[0-9a-f]{40,64}$/;

// A base other than HEAD (the commit a range of turns began on) is used only while it names a commit here.
async function locationOf(dir, options, base) {
  const revision = COMMIT.test(String(base)) ? `${base}^{commit}` : 'HEAD';
  const out = await git(['rev-parse', '--show-toplevel', '--git-path', 'index', '--verify', revision], { ...options, cwd: dir });
  const [root, index, head] = out?.split('\n') ?? [];
  return head ? { root, index: path.resolve(dir, index), head } : null;
}

const UNREADABLE = Object.freeze({ kind: 'unreadable' });
// What git prints when it ran and found no repository; any other failure (an unsafe owner, a permission) says nothing.
const NOT_A_REPOSITORY = /not a git repository/i;
const NOT_GIT = Object.freeze({ kind: 'not_git' });

/**
 * Which repository `dir` belongs to: `{ kind: 'repository', path }`, `not_git` when git ran there and said it found
 * none, or `unreadable` when that could not be told (the folder is gone or unreadable, git refused it or did not
 * finish in time).
 */
async function repositoryOf(dir, options) {
  if (!(await stat(dir).then((entry) => entry.isDirectory(), () => false))) return UNREADABLE;
  const result = await runProcess('git', ['rev-parse', '--git-common-dir'], { ...options, cwd: dir }).catch(() => null);
  if (result?.code === 0) return { kind: 'repository', path: await realpath(path.resolve(dir, result.stdout.trim())) };
  return Number.isInteger(result?.code) && NOT_A_REPOSITORY.test(result.stderr ?? '') ? NOT_GIT : UNREADABLE;
}

/**
 * `null` when `dir` may be read as a tree of `within`'s repository, else the snapshot to record instead. A session
 * directory that is no repository at all (a plain workspace folder) claims no tree, so a check that changed into a
 * repository is that repository's tree: the session's work happened there.
 */
async function outsideRepositoryOf(dir, within, options) {
  const [mine, theirs] = await Promise.all([repositoryOf(dir, options), repositoryOf(within, options)]);
  if (mine.kind === 'unreadable' || theirs.kind === 'unreadable') return { snapshot: { diff_omitted: DIFF_OMITTED.UNAVAILABLE } };
  if (mine.kind === 'repository' && theirs.kind === 'not_git') return null;
  return mine.kind === 'repository' && theirs.kind === 'repository' && mine.path === theirs.path ? null : { snapshot: null };
}

// Untracked files join the diff as intent-to-add entries of a scratch copy of the index, so the diff shows them as
// new files while the person's own index stays untouched. Git finds them itself: their names never pass through here.
async function workTreeDiff({ root, index, head }, options) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'evolver-diff-'));
  try {
    const scratchIndex = path.join(scratch, 'index');
    const original = await stat(index, { bigint: true }).catch(() => null);
    if (original && await copyFile(index, scratchIndex).then(() => true, () => false)) {
      // Git rechecks same-timestamp edits when the index is at least as old as the entry.
      const indexTime = Number(original.mtimeMs / 1000n);
      await utimes(scratchIndex, indexTime, indexTime);
    }
    const scratchOptions = { ...options, cwd: root, env: { ...options.env, GIT_INDEX_FILE: scratchIndex } };
    const added = await git(['add', '--intent-to-add', '--', '.'], scratchOptions);
    return added === null ? null : await git(diffArgsOf(head), { ...scratchOptions, encoding: 'buffer' });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const gitOptionsOf = (env) => ({ env: { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }, signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) });

/**
 * The git work tree a range of turns ran in, as `{ root, head, diff }`: applying `diff` (the work tree against `head`,
 * untracked files included) to `head` gives the files the last turn's checks ran on. `head` is `base`, the commit the
 * range began on, so changes committed meanwhile are in the diff; HEAD when none is given or `base` is gone. A tree
 * that cannot be rebuilt that way is only `{ diff_omitted }`, the reason (see `diffFieldsOf`), with no root or head
 * that anyone could replay it from. Null outside a git repository or before its first commit. With `within`, null
 * only when `dir` is known to be no tree of `within`'s repository (a plain folder, another clone or repository;
 * another worktree of the project is the same one), and `{ diff_omitted: 'unavailable' }` when that cannot be told
 * (`dir` or `within` gone or unreadable, git too slow), so a caller never mistakes a tree it could not read for one
 * it may replace. `head(dir)` is `{ root, head }` of HEAD now,
 * null outside a repository.
 */
export function projectSnapshotOf(env = process.env) {
  return {
    async snapshot(dir, { base = null, within = null } = {}) {
      // The repository check has its own deadline, so it never eats into the snapshot's.
      const outside = within ? await outsideRepositoryOf(dir, within, gitOptionsOf(env)) : null;
      if (outside) return outside.snapshot;
      const options = gitOptionsOf(env);
      const location = (base && await locationOf(dir, options, base).catch(() => null)) || await locationOf(dir, options).catch(() => null);
      if (!location) return within ? { diff_omitted: DIFF_OMITTED.UNAVAILABLE } : null;
      const diff = await workTreeDiff(location, options).catch(() => null);
      const fields = diffFieldsOf(diff);
      return fields.diff === undefined ? fields : { root: location.root, head: location.head, ...fields };
    },
    async head(dir) {
      const location = await locationOf(dir, gitOptionsOf(env)).catch(() => null);
      return location ? { root: location.root, head: location.head } : null;
    },
  };
}
