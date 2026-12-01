// SPDX-License-Identifier: Apache-2.0
/**
 * Shipping ledger rows to the control plane (D39).
 *
 * The data plane remains the ledger's writer; the control plane is where the
 * close reads from. The shipper is the pipe between them.
 *
 * **At-least-once, idempotent at the sink.** A failed batch stays queued and is
 * retried with exponential backoff; the control plane upserts by
 * `(org, request_id)`, so a retry cannot duplicate a row. The queue is bounded:
 * a control plane that stays down while the buffer fills drops the **oldest**
 * rows and reports the loss, because an unbounded queue turns an outage into
 * memory exhaustion. The durable JSONL ledger still has every row, so a restart
 * can replay it.
 *
 * The queue is {@link RetryingQueue} — the same machine the ledger writer runs
 * This shipper names its policy: `dropPolicy: 'oldest'` and one batch per
 * flush, because the durable copy already exists locally and a burst must not
 * stall the pipe.
 */

import type { LedgerRecord } from './ledger.ts'
import { RetryingQueue } from './queue.ts'

/** The transport a batch is sent over. */
export type UsageShipSender = (records: readonly LedgerRecord[]) => Promise<void>

/** The shipper's options. */
export interface UsageShipperOptions {
  /** The sender. It throws when the control plane did not accept the batch. */
  readonly send: UsageShipSender
  /** The maximum rows per batch; defaults to 200. */
  readonly maxBatch?: number
  /** The maximum queued rows; defaults to 10,000. */
  readonly maxBuffered?: number
  /** The first retry delay; defaults to 1 second. */
  readonly retryDelayMs?: number
  /** The retry delay ceiling; defaults to 30 seconds. */
  readonly maxRetryDelayMs?: number
  /**
   * Whether a delivery failure is permanent (the control plane will refuse the
   * same batch on every retry). A permanent failure drops the batch and
   * reports its size instead of blocking the queue forever; the durable ledger
   * still holds the rows.
   */
  readonly isPermanent?: (error: unknown) => boolean
  /** Receives a delivery failure and the rows dropped to make room. */
  readonly onError?: (error: unknown, dropped: number) => void
}

/** The shipper. */
export class UsageShipper {
  private readonly queue: RetryingQueue<LedgerRecord>

  constructor(options: UsageShipperOptions) {
    this.queue = new RetryingQueue<LedgerRecord>({
      send: options.send,
      maxBatch: options.maxBatch ?? 200,
      maxBuffered: options.maxBuffered ?? 10_000,
      retryDelayMs: options.retryDelayMs ?? 1_000,
      maxRetryDelayMs: options.maxRetryDelayMs ?? 30_000,
      // A push drains immediately: the pipe is not on the request path.
      scheduleDelayMs: 0,
      flushMode: 'one',
      dropPolicy: 'oldest',
      fullMessage: 'the usage shipping buffer is full',
      leftoverMessage: 'usage rows remain unshipped at shutdown',
      ...(options.isPermanent !== undefined ? { isPermanent: options.isPermanent } : {}),
      ...(options.onError !== undefined ? { onError: options.onError } : {}),
    })
  }

  /** The number of rows waiting to be shipped. */
  get buffered(): number {
    return this.queue.buffered
  }

  /**
   * Queue one row without waiting.
   * @param record - the row.
   * @returns `false` when the row was dropped because the buffer was full.
   */
  enqueue(record: LedgerRecord): boolean {
    return this.queue.push(record)
  }

  /**
   * Send one batch and schedule the next.
   *
   * A failure keeps the batch at the front of the queue and schedules a retry
   * with backoff; a success resets the backoff.
   * @returns when this attempt finished.
   */
  async flush(): Promise<void> {
    await this.queue.flush()
  }

  /**
   * Stop accepting rows, drain what is queued, and report the rest.
   *
   * A shutdown is not the place to retry forever: one drain is attempted, and
   * anything left is reported. The ledger still holds it.
   * @returns when the attempt finished.
   */
  async close(): Promise<void> {
    await this.queue.close()
  }
}
