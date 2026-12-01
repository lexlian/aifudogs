// SPDX-License-Identifier: Apache-2.0
/**
 * The rebuildable audit index.
 *
 * The ledger is append-only and WORM; the query index is mutable and
 * **disposable**. That asymmetry is the design: an index that can be deleted
 * and rebuilt from the ledger cannot be a place an attacker hides a change,
 * and a corrupted index is an operational incident, not an evidentiary one.
 *
 * ```
 * const index = rebuild(chain.records())
 * index.query({ actor: 'admin:alice', since: '2026-11-01T00:00:00Z' })
 * ```
 *
 * {@link InMemoryAuditStore} is the v1 store: append-only in memory, with the
 * index rebuilt on demand. Persistence belongs to the control plane's own
 * store (D16); this package owns the shape, not the disk.
 */

import type { AuditRecord, ChainHead } from './chain.ts'

/** The query a caller may run against the index. All members are optional. */
export interface AuditFilter {
  /** Exact actor match. */
  readonly actor?: string
  /** Exact action match. */
  readonly action?: string
  /** Exact event type match. */
  readonly type?: string
  /** Inclusive lower bound on `at`. */
  readonly since?: string
  /** Inclusive upper bound on `at`. */
  readonly until?: string
  /** Maximum records returned. Defaults to no limit. */
  readonly limit?: number
}

/** A built index. Derived state — safe to discard and rebuild. */
export interface AuditIndex {
  /** How many records the index covers. */
  readonly size: number
  /** The head of the indexed ledger, or null when it is empty. */
  readonly head: ChainHead | null
  /**
   * Query the index.
   * @param filter - the filter; an empty filter returns every record.
   * @returns matching records in ledger order (ascending `seq`).
   */
  query(filter?: AuditFilter): readonly AuditRecord[]
}

/** Add an index to a bucket map. */
function push(buckets: Map<string, number[]>, key: string, index: number): void {
  const bucket = buckets.get(key)
  if (bucket === undefined) buckets.set(key, [index])
  else bucket.push(index)
}

/** The smallest candidate bucket, or null when no bucket narrows the scan. */
function candidates(
  filter: AuditFilter,
  byActor: ReadonlyMap<string, readonly number[]>,
  byAction: ReadonlyMap<string, readonly number[]>,
  byType: ReadonlyMap<string, readonly number[]>,
): readonly number[] | null {
  const buckets: Array<readonly number[] | undefined> = []
  if (filter.actor !== undefined) buckets.push(byActor.get(filter.actor))
  if (filter.action !== undefined) buckets.push(byAction.get(filter.action))
  if (filter.type !== undefined) buckets.push(byType.get(filter.type))

  let smallest: readonly number[] | null = null
  for (const bucket of buckets) {
    if (bucket !== undefined && (smallest === null || bucket.length < smallest.length)) smallest = bucket
  }
  return smallest
}

/** Parse a bound, failing loudly rather than comparing NaN. */
function bound(value: string, name: 'since' | 'until'): number {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) throw new RangeError(`the audit filter's \`${name}\` is not an ISO-8601 timestamp: ${value}`)
  return parsed
}

/**
 * Rebuild the index from records.
 *
 * The only source of truth is the ledger. This function never reads an
 * existing index and never validates the chain — verification is
 * {@link ./chain.ts}'s job, and the two must not be conflated: an index built
 * over a broken chain still answers queries, and its head tells the reader
 * what it covered.
 * @param records - the records, in ledger order.
 * @returns the index.
 */
export function rebuild(records: readonly AuditRecord[]): AuditIndex {
  const entries = [...records]
  const byActor = new Map<string, number[]>()
  const byAction = new Map<string, number[]>()
  const byType = new Map<string, number[]>()
  const times: number[] = []

  for (const [index, record] of entries.entries()) {
    const at = Date.parse(record.at)
    times.push(at)
    push(byActor, record.event.actor, index)
    push(byAction, record.event.action, index)
    push(byType, record.event.type, index)
  }

  const last = entries[entries.length - 1]
  const head: ChainHead | null = last === undefined ? null : { seq: last.seq, hash: last.hash }

  return {
    size: entries.length,
    head,
    query(filter: AuditFilter = {}): readonly AuditRecord[] {
      const since = filter.since === undefined ? undefined : bound(filter.since, 'since')
      const until = filter.until === undefined ? undefined : bound(filter.until, 'until')
      const limit = filter.limit ?? Number.POSITIVE_INFINITY
      const narrowed = candidates(filter, byActor, byAction, byType)
      const indices: Iterable<number> = narrowed ?? entries.keys()
      const found: AuditRecord[] = []

      for (const index of indices) {
        if (found.length >= limit) break
        const record = entries[index]
        const at = times[index]
        if (record === undefined || at === undefined) continue
        if (filter.actor !== undefined && record.event.actor !== filter.actor) continue
        if (filter.action !== undefined && record.event.action !== filter.action) continue
        if (filter.type !== undefined && record.event.type !== filter.type) continue
        if (since !== undefined && at < since) continue
        if (until !== undefined && at > until) continue
        found.push(record)
      }

      return found
    },
  }
}

/** The append-only v1 store with a disposable index. */
export class InMemoryAuditStore {
  private readonly entries: AuditRecord[]
  private cached: AuditIndex | null = null

  /**
   * @param records - the starting ledger, e.g. one restored from NDJSON.
   */
  constructor(records: readonly AuditRecord[] = []) {
    this.entries = [...records]
  }

  /**
   * Append one record. The index is invalidated, not updated in place: the
   * next query rebuilds it from the ledger.
   * @param record - the record.
   */
  append(record: AuditRecord): void {
    this.entries.push(record)
    this.cached = null
  }

  /**
   * The ledger, in order. A read-only view — the store is the only writer.
   * @returns the records.
   */
  records(): readonly AuditRecord[] {
    return this.entries
  }

  /**
   * The newest record's position and hash.
   * @returns the head, or null before the first append.
   */
  head(): ChainHead | null {
    const last = this.entries[this.entries.length - 1]
    return last === undefined ? null : { seq: last.seq, hash: last.hash }
  }

  /**
   * Rebuild the index from the ledger and cache it.
   * @returns the index.
   */
  index(): AuditIndex {
    this.cached ??= rebuild(this.entries)
    return this.cached
  }

  /**
   * Query through the cached index.
   * @param filter - the filter.
   * @returns matching records in ledger order.
   */
  query(filter: AuditFilter = {}): readonly AuditRecord[] {
    return this.index().query(filter)
  }
}

/** One day, in milliseconds. */
const DAY_MS = 86_400_000

/** Options for {@link WindowedAuditStore}. */
export interface WindowedAuditStoreOptions {
  /** How many days of records to keep online; `0` means unbounded. Defaults to 7. */
  readonly queryWindowDays?: number
  /** The clock that advances the window. Defaults to the wall clock. */
  readonly now?: () => Date
  /** Records to seed the window with, e.g. the durable tail read at startup. */
  readonly records?: readonly AuditRecord[]
}

/** The explicit boundary the console reports for records outside the window. */
export interface AuditWindowBoundary {
  /** The configured horizon in days; `0` means unbounded. */
  readonly queryWindowDays: number
  /** The lower time bound, or `null` when unbounded. */
  readonly retainSince: string | null
  /** The smallest `seq` still retained, or `trimmedThrough + 1` when empty. */
  readonly earliestSeq: number
  /** The `seq` of the last record trimmed away. */
  readonly trimmedThrough: number
}

/**
 * The bounded online index used by the console and the egress screens.
 *
 * This is derived state, not evidence: the full history stays in the rotating
 * ledger and is still verified end to end. Trimming is by `seq` order from the
 * front, never by a timestamp scan — `at` is wall-clock at append and concurrent
 * requests wrote it out of order, so a late record may carry an older `at`
 * than records before it. Such a record is kept until it reaches the front of
 * the chain; no appended attempt is ever dropped on arrival. The head is
 * never trimmed, so `head()` stays the live chain head across window moves.
 */
export class WindowedAuditStore {
  private readonly entries: AuditRecord[]
  private readonly days: number
  private readonly now: () => Date
  private cached: AuditIndex | null = null
  private trimmed = 0

  constructor(options: WindowedAuditStoreOptions = {}) {
    this.days = options.queryWindowDays ?? 7
    this.now = options.now ?? (() => new Date())
    if (!Number.isSafeInteger(this.days) || this.days < 0) {
      throw new RangeError(`audit.queryWindowDays must be a non-negative integer, got ${String(this.days)}`)
    }
    this.entries = [...(options.records ?? [])]
    if (this.entries.length > 0) this.trim()
  }

  /** Drop records that fell out of the horizon, keeping the chain head. */
  private trim(): void {
    if (this.days === 0) return
    const cutoff = this.now().getTime() - this.days * DAY_MS
    while (this.entries.length > 1) {
      const oldest = this.entries[0]
      if (oldest === undefined || !Number.isFinite(Date.parse(oldest.at)) || Date.parse(oldest.at) >= cutoff) break
      this.trimmed = oldest.seq
      this.entries.shift()
    }
  }

  /** The configured horizon. `0` means unbounded. */
  get queryWindowDays(): number {
    return this.days
  }

  /** The lower time bound of the online window, or `null` when unbounded. */
  get retainSince(): string | null {
    if (this.days === 0) return null
    return new Date(this.now().getTime() - this.days * DAY_MS).toISOString()
  }

  /** The smallest `seq` still retained, or `trimmed + 1` when the window is empty. */
  get earliestSeq(): number {
    return this.entries[0]?.seq ?? this.trimmed + 1
  }

  /** The `seq` of the last record trimmed away. */
  get trimmedThrough(): number {
    return this.trimmed
  }

  /** Everything the console needs to report an explicit window boundary. */
  boundary(): AuditWindowBoundary {
    return {
      queryWindowDays: this.days,
      retainSince: this.retainSince,
      earliestSeq: this.earliestSeq,
      trimmedThrough: this.trimmed,
    }
  }

  /**
   * Append one record and advance the window.
   * @param record - the record just appended to the chain.
   */
  append(record: AuditRecord): void {
    this.entries.push(record)
    this.trim()
    this.cached = null
  }

  /** The retained records, in ledger order. A read-only view. */
  records(): readonly AuditRecord[] {
    return this.entries
  }

  /** The newest record's position and hash — never trimmed. */
  head(): ChainHead | null {
    const last = this.entries[this.entries.length - 1]
    return last === undefined ? null : { seq: last.seq, hash: last.hash }
  }

  /** Rebuild the index over the retained records. */
  index(): AuditIndex {
    this.cached ??= rebuild(this.entries)
    return this.cached
  }

  /** Query the retained records. */
  query(filter: AuditFilter = {}): readonly AuditRecord[] {
    return this.index().query(filter)
  }
}
