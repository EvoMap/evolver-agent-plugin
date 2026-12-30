import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/check-orca-version.mjs', import.meta.url));

function releasedRepo(t, files) {
  const repo = mkdtempSync(join(tmpdir(), 'evolver-orca-version-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  const write = (path, text) => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  git('init', '--quiet', '-b', 'main');
  write('README.md', 'x');
  for (const [path, text] of Object.entries(files)) write(path, text);
  git('add', '.');
  git('commit', '--quiet', '-m', 'release');
  git('branch', 'release');
  const check = () => {
    git('add', '.');
    return spawnSync(process.execPath, [script, 'release'], { cwd: repo, encoding: 'utf8' });
  };
  return { write, check };
}

const manifest = (version) => JSON.stringify({ id: 'evolver', version });
const RELEASED = { 'orca/orca-plugin.json': manifest('0.1.0'), 'orca/src/worker.mjs': 'one' };

test('a changed orca/ needs a version the last release did not have', (t) => {
  const { write, check } = releasedRepo(t, RELEASED);
  assert.equal(check().status, 0);

  write('orca/src/worker.mjs', 'two');
  const refused = check();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /orca\/ changed since release, but its version is still 0\.1\.0/);

  write('orca/orca-plugin.json', manifest('0.1.1'));
  assert.equal(check().status, 0);
});

test('changes elsewhere, and a first release of orca/, pass', (t) => {
  const elsewhere = releasedRepo(t, RELEASED);
  elsewhere.write('README.md', 'y');
  assert.equal(elsewhere.check().status, 0);

  const first = releasedRepo(t, {});
  first.write('orca/orca-plugin.json', manifest('0.1.0'));
  assert.equal(first.check().status, 0);
});

test('a release that cannot be read fails the check', (t) => {
  const { check } = releasedRepo(t, RELEASED);
  assert.equal(check().status, 0);
  const missing = spawnSync(process.execPath, [script, 'no-such-ref'], { cwd: tmpdir(), encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
});

test('CI compares orca/ with the release branch before anything is published', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const job = workflow.slice(workflow.indexOf('  test:'), workflow.indexOf('  windows-minimax:'));
  assert.match(job, /run: git fetch --depth 1 origin release:refs\/remotes\/origin\/release\n\s+- run: node scripts\/check-orca-version\.mjs origin\/release/);
});
