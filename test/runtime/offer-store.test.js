import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';

import { fileStoresOf } from '../../lib/runtime/store/file-stores.js';

const ID = `sha256:${'2'.repeat(64)}`;

test('an offer is a private file whose name every platform takes, read back by its asset id and pruned once old', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'evolver-offers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { offers, prune } = fileStoresOf({ dir, agent: 'testagent' });
  await offers.save([{ id: ID, text: 'body' }]);
  const file = offers.where(ID);
  assert.equal(basename(file), '222222222222.md');
  assert.equal(readFileSync(file, 'utf8'), 'body\n');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await offers.read(ID), 'body');
  assert.equal(await offers.read(`sha256:${'3'.repeat(64)}`), '');
  utimesSync(file, new Date(0), new Date(0));
  prune();
  assert.equal(await offers.read(ID), '');
});
