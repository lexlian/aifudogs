// SPDX-License-Identifier: Apache-2.0
/**
 * The erasure record for an L1 namespace purge (D-C5).
 *
 * A purge is a **ledger event, not a cache event**: the cache is exactly what
 * is being destroyed, so the proof of the erasure cannot live in it. The record
 * is appended to `<dataDir>/cache-purge.jsonl`, one JSON object per line, and
 * nothing in the serving path reads or rewrites that file — a restart, a cache
 * flush or a store swap leaves it intact.
 *
 * It is deliberately separate from `usage.jsonl`: a purge is not a request, and
 * a billing reader that had to tolerate a foreign record shape would be one
 * refactor away from mis-pricing a month.
 */

import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CacheStore } from '@aifudogs/gateway-cache'

/** One erasure event. */
export interface PurgeRecord {
  /** The record kind, so the file is self-describing. */
  readonly type: 'cache.purge'
  /** When it happened, ISO 8601. */
  readonly at: string
  /** The namespace that was cleared. */
  readonly namespace: string
  /** How many entries were removed; zero is a valid, recorded outcome. */
  readonly removed: number
  /** The human who ran it — an erasure without a name is not auditable. */
  readonly actor: string
  /** The store that was cleared, so a reader can tell a shared purge from a local one. */
  readonly store: 'memory' | 'redis'
}

/** The options a purge takes. */
export interface PurgeOptions {
  /** The store to clear. */
  readonly store: CacheStore
  /** The namespace to clear. */
  readonly namespace: string
  /** The operator, recorded on the event. */
  readonly actor: string
  /** The append-only file the event is written to. */
  readonly ledgerPath: string
  /** The store kind, for the record. */
  readonly storeKind: 'memory' | 'redis'
  /** The clock, injectable for tests. */
  readonly now?: () => Date
}

/**
 * Clear a namespace and record the erasure.
 * @param options - the store, the namespace, the operator and the ledger.
 * @returns the record that was appended.
 */
export async function purgeNamespace(options: PurgeOptions): Promise<PurgeRecord> {
  const removed = await options.store.deleteNamespace(options.namespace)
  const record: PurgeRecord = {
    type: 'cache.purge',
    at: (options.now ?? (() => new Date()))().toISOString(),
    namespace: options.namespace,
    removed,
    actor: options.actor,
    store: options.storeKind,
  }
  await mkdir(dirname(options.ledgerPath), { recursive: true })
  // One `appendFile` of one line: a crash either writes the record or does not,
  // and a partial line is detectable by the reader rather than silently merged
  // into the next event.
  await appendFile(options.ledgerPath, `${JSON.stringify(record)}\n`, 'utf8')
  return record
}
