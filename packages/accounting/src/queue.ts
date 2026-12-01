// SPDX-License-Identifier: Apache-2.0
/**
 * A bounded, retrying batch queue — the one implementation.
 *
 * Two callers need the same machine: the local ledger writer (durable, so it
 * keeps a failed batch at the front and **refuses the newest row** when its
 * buffer is full) and the control-plane shipper (best-effort, so it **evicts the
 * oldest** row because the durable copy already exists locally). They were two
 * copies of the same single-flight drain, exponential backoff, bounded close and
 * error sink, differing only in that policy — and the decision record described
 * the writer with the shipper's rule.
 *
 * The drop policy is therefore an explicit option here, named at each call
 * site, and the rest is shared: a failure keeps the batch at the front and
 * retries with backoff, a success resets it, and `close()` reports whatever it
 * could not send instead of growing without bound.
 */

/** Which row a full buffer discards. */
export type DropPolicy = 'newest' | 'oldest'

/** Whether one `flush()` drains every batch or one. */
export type FlushMode = 'all' | 'one'

/** The queue's options. */
export interface RetryingQueueOptions<T> {
  /** Send one batch. It throws when the receiver did not accept it. */
  readonly send: (batch: readonly T[]) => Promise<void>
  /** The maximum rows per batch; defaults to 100. */
  readonly maxBatch?: number
  /** The maximum buffered rows; defaults to 10,000. */
  readonly maxBuffered?: number
  /** The first retry delay; defaults to 250 ms. */
  readonly retryDelayMs?: number
  /** The retry delay ceiling; defaults to 30 s. */
  readonly maxRetryDelayMs?: number
  /**
   * What a full buffer discards.
   *
   * `newest` refuses the arriving row and reports it; `oldest` evicts the
   * front. The choice is the caller's, and it is named at the call site.
   */
  readonly dropPolicy?: DropPolicy
  /** The delay before the automatic drain a push arms; defaults to 0. */
  readonly scheduleDelayMs?: number
  /** Whether one `flush()` drains every batch or one; defaults to `one`. */
  readonly flushMode?: FlushMode
  /** The message a full buffer reports. */
  readonly fullMessage?: string
  /** The message `close()` reports for unsent rows. */
  readonly leftoverMessage?: string
  /**
   * Whether a delivery failure can never succeed on a retry (a 4xx the
   * receiver will always refuse, for example).
   *
   * A permanent failure drops the batch instead of pinning it at the front
   * forever: the durable copy is the caller's, and an unshippable row that
   * never leaves the queue would block every row behind it. The drop is
   * reported through {@link RetryingQueueOptions.onError} with the batch size,
   * so it is visible rather than silent. Absent means every failure is
   * retried.
   */
  readonly isPermanent?: (error: unknown) => boolean
  /** Receives a delivery failure and the rows dropped to make room. */
  readonly onError?: (error: unknown, dropped: number) => void
}

/** The bounded queue. */
export class RetryingQueue<T> {
  private readonly buffer: T[] = []
  private readonly options: RetryingQueueOptions<T>
  private readonly maxBatch: number
  private readonly maxBuffered: number
  private readonly baseDelay: number
  private readonly maxDelay: number
  private readonly dropPolicy: DropPolicy
  private readonly flushMode: FlushMode
  private readonly onError: (error: unknown, dropped: number) => void
  private readonly isPermanent: (error: unknown) => boolean
  private timer: NodeJS.Timeout | undefined
  private inFlight: Promise<void> | undefined
  private delay: number
  private closed = false

  constructor(options: RetryingQueueOptions<T>) {
    this.options = options
    this.maxBatch = options.maxBatch ?? 100
    this.maxBuffered = options.maxBuffered ?? 10_000
    this.baseDelay = options.retryDelayMs ?? 250
    this.maxDelay = options.maxRetryDelayMs ?? 30_000
    this.dropPolicy = options.dropPolicy ?? 'newest'
    this.flushMode = options.flushMode ?? 'one'
    this.delay = this.baseDelay
    this.onError = options.onError ?? (() => { /* reported by the caller's sink */ })
    this.isPermanent = options.isPermanent ?? (() => false)
  }

  /** The number of rows waiting to be sent. */
  get buffered(): number {
    return this.buffer.length
  }

  /**
   * Queue one row without waiting.
   * @param item - the row.
   * @returns `false` when the buffer was full and the row was dropped.
   */
  push(item: T): boolean {
    if (this.closed) return false
    if (this.buffer.length >= this.maxBuffered) {
      this.onError(new Error(this.options.fullMessage ?? 'the queue is full'), 1)
      if (this.dropPolicy === 'newest') return false
      this.buffer.shift()
    }
    this.buffer.push(item)
    this.schedule(this.options.scheduleDelayMs ?? 0)
    return true
  }

  /** Arm the drain timer if it is not already armed. */
  private schedule(delayMs: number): void {
    if (this.closed || this.timer !== undefined || this.inFlight !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, delayMs)
    this.timer.unref?.()
  }

  /**
   * Drain the queue.
   *
   * With `flushMode: 'all'` every batch is sent before this resolves; with
   * `'one'` a single batch is sent and the next is scheduled. A failure keeps
   * the batch at the front, arms a backoff and returns.
   * @returns when this attempt finished.
   */
  async flush(): Promise<void> {
    if (this.inFlight !== undefined) {
      if (this.flushMode === 'one') return this.inFlight
      await this.inFlight
      if (this.buffer.length === 0) return
    }
    const run = async (): Promise<void> => {
      while (this.buffer.length > 0) {
        const batch = this.buffer.slice(0, this.maxBatch)
        try {
          await this.options.send(batch)
          this.buffer.splice(0, batch.length)
          this.delay = this.baseDelay
        } catch (error) {
          if (this.isPermanent(error)) {
            // A refusal the receiver will repeat: dropping the batch is the
            // only way the rows behind it ever ship. The durable copy is the
            // caller's, and the drop is reported with its size.
            this.buffer.splice(0, batch.length)
            this.onError(error, batch.length)
            this.delay = this.baseDelay
            continue
          }
          // The batch stays at the front: a transient fault must not lose
          // spend, and the buffer's bound is the limit (D-BILL-8).
          this.onError(error, 0)
          this.delay = Math.min(this.maxDelay, Math.max(this.baseDelay, this.delay * 2))
          this.schedule(this.delay)
          return
        }
        if (this.flushMode === 'one') {
          if (this.buffer.length > 0) this.schedule(0)
          return
        }
      }
    }
    this.inFlight = run().finally(() => {
      this.inFlight = undefined
      if (this.buffer.length > 0 && this.timer === undefined) this.schedule(this.delay)
    })
    await this.inFlight
  }

  /**
   * Stop accepting rows, drain what is queued, and report the rest.
   *
   * A shutdown is not the place to retry forever: the loop ends when a drain
   * makes no progress, and the remaining rows are reported for the caller's
   * sink (the ledger keeps them on disk; the shipper's copy already exists).
   * @returns when the attempt finished.
   */
  async close(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.closed = true
    if (this.inFlight !== undefined) await this.inFlight
    while (this.buffer.length > 0) {
      const before = this.buffer.length
      await this.flush()
      if (this.buffer.length === before) {
        this.onError(new Error(this.options.leftoverMessage ?? 'rows remain unsent at close'), this.buffer.length)
        break
      }
    }
  }
}
