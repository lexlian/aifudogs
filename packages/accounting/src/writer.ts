// SPDX-License-Identifier: Apache-2.0
/**
 * The buffered async ledger writer.
 *
 * `record()` is synchronous: it appends to an in-memory queue and returns. A
 * timer drains the queue in batches off the request path, so the client's
 * response never waits for a disk write. `flush()` is the test and shutdown
 * seam; `close()` flushes what is buffered before releasing the ledger.
 *
 * The queue itself is {@link RetryingQueue} — the same machine the control-plane
 * shipper runs. This writer names its policy: a full buffer **refuses the
 * newest row**, because the rows at risk during a storage outage are the ones
 * arriving now, which are the current period's, and the failed batch is already
 * retried at the front (D-BILL-8, corrected 2026-11-14).
 */

import type { LedgerRecord, UsageLedger } from './ledger.ts'
import { RetryingQueue } from './queue.ts'

/** The writer's options. */
export interface LedgerWriterOptions {
  /** How often the queue drains; defaults to 100 ms. */
  readonly flushIntervalMs?: number
  /** The maximum rows per append call; defaults to 100. */
  readonly maxBatch?: number
  /** The maximum buffered rows before `record()` refuses; defaults to 10,000. */
  readonly maxBuffered?: number
  /** The first retry delay; defaults to 250 ms. */
  readonly retryDelayMs?: number
  /** The retry delay ceiling; defaults to 30 seconds. */
  readonly maxRetryDelayMs?: number
  /** Receives a ledger failure; defaults to a no-op. */
  readonly onError?: (error: unknown, dropped: number) => void
}

/** The buffered writer. */
export class LedgerWriter {
  private readonly ledger: UsageLedger
  private readonly queue: RetryingQueue<LedgerRecord>

  constructor(ledger: UsageLedger, options: LedgerWriterOptions = {}) {
    this.ledger = ledger
    this.queue = new RetryingQueue<LedgerRecord>({
      send: batch => ledger.appendMany(batch),
      maxBatch: options.maxBatch ?? 100,
      maxBuffered: options.maxBuffered ?? 10_000,
      retryDelayMs: options.retryDelayMs ?? 250,
      maxRetryDelayMs: options.maxRetryDelayMs ?? 30_000,
      scheduleDelayMs: options.flushIntervalMs ?? 100,
      // The writer drains everything a flush can: a shutdown must not leave a
      // half-written batch behind a 100 ms timer.
      flushMode: 'all',
      dropPolicy: 'newest',
      fullMessage: 'the ledger buffer is full',
      leftoverMessage: 'ledger rows remain unflushed at close',
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    })
  }

  /** The number of rows waiting to be written. */
  get buffered(): number {
    return this.queue.buffered
  }

  /**
   * Enqueue one record without waiting.
   * @param record - the record.
   * @returns `false` when the buffer is full and the row was dropped.
   */
  record(record: LedgerRecord): boolean {
    return this.queue.push(record)
  }

  /**
   * Drain the queue now.
   * @returns when the current buffer has been written.
   */
  async flush(): Promise<void> {
    await this.queue.flush()
  }

  /**
   * Flush and release.
   */
  async close(): Promise<void> {
    await this.queue.close()
    await this.ledger.close()
  }
}
