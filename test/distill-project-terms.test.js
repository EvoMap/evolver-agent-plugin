import assert from 'node:assert/strict';
import { test } from 'node:test';

import { projectTermsIn, projectTermsOf } from '../lib/distill/project-terms.js';

const DIFF = [
  'diff --git a/src/billing/invoice.ts b/src/billing/invoice.ts',
  '+++ b/src/billing/invoice.ts',
  '+export function invoiceTotal(lines) {',
  '+  const total = sum(lines);',
  '+  const limit = process.env.BILLING_RETRY_LIMIT;',
  ' const NODE_ENV_NAME = 1;',
].join('\n');

test('a project\'s terms are its repository\'s names, what its diff declared, the constants its change or answers named, and the files it edited', () => {
  const record = [
    { kind: 'command', text: 'grep -r SHARED_CACHE_KEY .' },
    { kind: 'output', text: 'HTTP 429 from UPSTREAM_GATEWAY_LIMIT' },
    { kind: 'edit', text: 'src/billing/invoice.ts' },
    { kind: 'edit', text: 'package.json' },
    { kind: 'answer', text: 'Raised LEDGER_SYNC_WINDOW and kept NODE_OPTIONS as is.' },
  ];
  const terms = projectTermsOf({ record, project: { diff: DIFF }, projectDir: '/Users/me/code/acme-ledger/.claude/worktrees/fix-retry' });
  assert.deepEqual(terms, ['acme-ledger', 'ledger', 'invoiceTotal', 'BILLING_RETRY_LIMIT', 'LEDGER_SYNC_WINDOW', 'billing/invoice.ts', 'invoice.ts']);
});

test('a Gene names a project term only as a whole word, in any case', () => {
  const gene = { title: 'Cap retries', signals: ['429 from the gateway'], summary: 'See Ledger sync.', strategy: ['Read the ledgers table.'], validation: 'rerun', avoid: ['Editing invoice.tsx.'] };
  assert.deepEqual(projectTermsIn(gene, ['ledger', 'invoice.ts', 'acme-ledger']), ['ledger']);
});
