// SPDX-License-Identifier: MIT
// Copyright (c) 2026 EvoMap

import { deliverPending, isLocalRecordDue, postPending } from '../reuse.js';

const canPost = ({ settings }) => settings?.orcaConsent !== true || settings.recall === true;

function ledgersOf(ports) {
  const { identity, proxy, ledger } = ports;
  return {
    canPost: () => canPost(ports),
    proxyFetch: (method, path, body) => proxy.request(method, path, body),
    recordLocally: (entry) => ledger.record({ ...entry, platform: identity.agent }),
    onRejected: async () => {},
  };
}

/** Posts the queued reuse reports to the Hub, retrying the unsettled ones; one process at a time holds the outbox. */
export async function deliverReports(ports) {
  if (!canPost(ports)) return true;
  return ports.outbox.drain((due, afterAttempt) => postPending(ledgersOf(ports), due, ports.clock.now(), afterAttempt));
}

/** Records the delivered reports in the local ledger, whose evolver-core loads, when one is due, before the outbox is taken. */
export async function recordReports(ports) {
  if (!(await ports.outbox.some(isLocalRecordDue))) return true;
  await ports.ledger.load();
  return ports.outbox.drain((due, afterAttempt) => deliverPending(ledgersOf(ports), due, ports.clock.now(), afterAttempt));
}
