// SPDX-License-Identifier: Apache-2.0
/**
 * Bounded deferred work — the seam that takes disk and cache I/O off the
 * response path without losing ordering.
 *
 * A push into a `drop-tail` queue resolves immediately: the item is in memory
 * and a short timer or an explicit `flush()` will drain it. That is the
 * guarantee a 200 carries in `durability: async` — not durability, but an
 * in-memory record with a hash already on the span. `block` is the compliance
 * profile: a full buffer holds the caller until there is room (the
 * backpressure is visible, never a silent drop).
 *
 * The bound is **both** rows and bytes (`sizeOf`). A row-only bound is unsafe
 * for `full_payload` audit records of up to 2 MiB: ten thousand of those are
 * 20 GiB. `bytes` is tracked from the value handed to `push`, so a caller that
 * knows the encoded size can pass it directly instead of supplying `sizeOf`.
 *
 * Ordering is a single-flight invariant: one drain owns the front of the FIFO
 * at a time, a failed batch stays at the front, and a waiter admitted from a
 * full buffer joins the tail. A permanent refusal drops that batch so the rows
 * behind it can ship, reporting the drop to `onError`.
 *
 * One instance per concern: a stuck SIEM must not head-of-line-block local
 * audit file writes. See `docs/architecture.md` §3.2 for the closing path.
 */

/** What a full buffer does when the arriving item does not fit. */
export type DeferredDropPolicy = 'drop-tail' | 'drop-oldest' | 'block'

/** The deferred queue's options. */
export interface DeferredWorkOptions<T> {
  /**
   * Send one batch. Throws when the receiver did not accept it; the batch then
   * stays at the front and is retried with backoff.
   */
  readonly send: (batch: readonly T[]) => Promise<void>
  /** The encoded size of one item, in bytes. Defaults to zero. */
  readonly sizeOf?: (item: T) => number
  /** The maximum buffered items; defaults to 10,000. */
  readonly maxBufferedRecords?: number
  /** The maximum buffered bytes; defaults to 64 MiB. Use `Infinity` for rows-only. */
  readonly maxBufferedBytes?: number
  /** The maximum items handed to `send` at once; defaults to 256. */
  readonly maxBatch?: number
  /** The delay before the automatic drain after a push; defaults to 5 ms. */
  readonly flushMs?: number
  /** The first retry delay; defaults to 25 ms. */
  readonly retryDelayMs?: number
  /** The retry delay ceiling; defaults to 1 s. */
  readonly maxRetryDelayMs?: number
  /**
   * Tail-drop by default (the only safe policy for a seq-ordered audit trail).
   * `drop-oldest` evicts older work for a newer arrival — right for a cache,
   * wrong for a chain. `block` holds the caller until there is room.
   */
  readonly dropPolicy?: DeferredDropPolicy
  /** Whether a failure can never succeed on a retry (a permanent 4xx, say). */
  readonly isPermanent?: (error: unknown) => boolean
  /**
   * The error sink. `dropped` is zero for a transient failure, and the number
   * of items actually discarded for a tail drop, a permanent refusal or the
   * leftovers at close. One call per such event.
   */
  readonly onError?: (error: unknown, dropped: number) => void
  /** The message reported when a full or closed buffer refuses an item. */
  readonly fullMessage?: string
  /** The message reported for items still unsent at close. */
  readonly leftoverMessage?: string
  /** The backlog ratio at which `onBacklog(high)` fires; defaults to 0.8. */
  readonly highWaterRatio?: number
  /** Fires once when the backlog crosses the high-water mark and once when it recovers. */
  readonly onBacklog?: (high: boolean, records: number, bytes: number) => void
  /**
   * Fires on every backlog change, including the ordinary pushes and drains
   * between crossings. This is the gauge feed; `onBacklog` is the notice feed.
   */
  readonly onBacklogChange?: (records: number, bytes: number) => void
  /** How many immediate drain attempts `close()` makes before reporting leftovers; defaults to 3. */
  readonly maxCloseAttempts?: number
}

/** One buffered item with the size accounted against the byte budget. */
interface Entry<T> {
  readonly item: T
  readonly bytes: number
}

/** A `block`-mode caller waiting for room, in arrival order. */
interface Waiter<T> extends Entry<T> {
  readonly resolve: (accepted: boolean) => void
}

/**
 * A bounded, byte-aware, single-flight deferred queue.
 *
 * `P` is the configured drop policy. It only changes the return type of
 * {@link DeferredWork.push}: a `drop-tail` push is a plain boolean, so the hot
 * path pays for no promise; a `block` push is a promise that resolves when the
 * item is accepted (or `false` once the queue is closed).
 */
export class DeferredWork<T, P extends DeferredDropPolicy = 'drop-tail'> {
  private readonly buffer: Entry<T>[] = []
  private readonly waiters: Waiter<T>[] = []
  private readonly options: DeferredWorkOptions<T>
  private readonly send: (batch: readonly T[]) => Promise<void>
  private readonly sizeOf: (item: T) => number
  private readonly maxRecords: number
  private readonly maxBytes: number
  private readonly maxBatch: number
  private readonly flushMs: number
  private readonly baseDelay: number
  private readonly maxDelay: number
  private readonly dropPolicy: DeferredDropPolicy
  private readonly isPermanent: (error: unknown) => boolean
  private readonly onError: (error: unknown, dropped: number) => void
  private readonly highWaterRatio: number
  private readonly onBacklog: ((high: boolean, records: number, bytes: number) => void) | undefined
  private readonly onBacklogChange: ((records: number, bytes: number) => void) | undefined
  private readonly maxCloseAttempts: number
  private bytes = 0
  private dropped = 0
  private reportedRecords = -1
  private reportedBytes = -1
  private high = false
  private closed = false
  private timer: NodeJS.Timeout | undefined
  private inFlight: Promise<void> | undefined
  private delay: number

  constructor(options: DeferredWorkOptions<T> & { readonly dropPolicy?: P }) {
    this.options = options
    this.send = options.send
    this.sizeOf = options.sizeOf ?? (() => 0)
    this.maxRecords = options.maxBufferedRecords ?? 10_000
    this.maxBytes = options.maxBufferedBytes ?? 64 * 1024 * 1024
    this.maxBatch = options.maxBatch ?? 256
    this.flushMs = options.flushMs ?? 5
    this.baseDelay = options.retryDelayMs ?? 25
    this.maxDelay = options.maxRetryDelayMs ?? 1_000
    this.dropPolicy = options.dropPolicy ?? 'drop-tail'
    this.isPermanent = options.isPermanent ?? (() => false)
    this.onError = options.onError ?? (() => { /* reported by the caller's sink */ })
    this.highWaterRatio = options.highWaterRatio ?? 0.8
    this.onBacklog = options.onBacklog
    this.onBacklogChange = options.onBacklogChange
    this.maxCloseAttempts = options.maxCloseAttempts ?? 3
    this.delay = this.baseDelay
  }

  /** The number of items waiting to be sent. */
  get pendingRecords(): number {
    return this.buffer.length
  }

  /** The bytes accounted against the buffer's byte budget. */
  get pendingBytes(): number {
    return this.bytes
  }

  /** The number of items discarded so far, including leftovers at close. */
  get droppedItems(): number {
    return this.dropped
  }

  /** Whether `close()` has stopped this queue accepting work. */
  get isClosed(): boolean {
    return this.closed
  }

  /**
   * Count work a caller refused without offering it to the queue.
   *
   * A seq-ordered writer latches after its first refusal so a later record can
   * never land behind a gap; those later records are still lost and must be
   * counted. This reports them through the same `onError` path as an in-queue
   * drop without letting them into the FIFO.
   * @param count - the number of items the caller did not offer.
   */
  noteDropped(count: number): void {
    if (count > 0) this.recordDrop(count, new Error(this.options.fullMessage ?? 'the deferred queue is full'))
  }

  /**
   * Queue one item.
   *
   * In `drop-tail` mode this is synchronous: `false` means the item was
   * refused and reported, not that the caller should retry it — the record is
   * already in the in-memory chain and its hash is already on the span.
   * @param item - the work item.
   * @param bytes - an explicit encoded size, overriding `sizeOf` for this item.
   * @returns acceptance, now for tail-drop and eventually for block.
   */
  push(item: T, bytes?: number): P extends 'block' ? Promise<boolean> : boolean {
    const size = bytes ?? this.sizeOf(item)
    if (this.closed) {
      this.recordDrop(1, new Error(this.options.fullMessage ?? 'the deferred queue is closed'))
      return this.acceptResult(false)
    }
    // A caller already waiting owns the next free slot: never let a later
    // arrival jump the FIFO, even when the buffer currently has room.
    if (this.waiters.length > 0 || !this.fits(size)) {
      if (this.dropPolicy === 'block' && !this.closed && size <= this.maxBytes && this.maxRecords > 0) {
        return this.acceptResult(new Promise<boolean>(resolve => {
          this.waiters.push({ item, bytes: size, resolve })
        }))
      }
      if (this.dropPolicy === 'drop-oldest' && this.waiters.length === 0) {
        while (!this.fits(size)) {
          const oldest = this.buffer.shift()
          if (oldest === undefined) break
          this.bytes -= oldest.bytes
          this.recordDrop(1, new Error('the deferred queue evicted its oldest item to admit a newer one'))
        }
        if (this.fits(size)) {
          this.accept(item, size)
          return this.acceptResult(true)
        }
      }
      this.recordDrop(1, new Error(this.options.fullMessage ?? 'the deferred queue is full'))
      return this.acceptResult(false)
    }
    this.accept(item, size)
    return this.acceptResult(true)
  }

  /**
   * Drain what is buffered now. A transient failure leaves the batch at the
   * front, reports it and arms a retry; the returned `false` says the buffer
   * is not empty.
   * @returns whether every item was accepted by `send`.
   */
  async flush(): Promise<boolean> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (this.inFlight !== undefined) await this.inFlight
    if (this.buffer.length === 0) {
      this.releaseWaiters()
      return true
    }
    const run = async (): Promise<void> => {
      while (this.buffer.length > 0) {
        const batch = this.buffer.slice(0, this.maxBatch)
        try {
          await this.send(batch.map(entry => entry.item))
          this.remove(batch.length)
          this.delay = this.baseDelay
        } catch (error) {
          if (this.isPermanent(error)) {
            // A refusal the receiver will repeat: drop the batch so the work
            // behind it can ship, and say how much was lost.
            this.remove(batch.length)
            this.recordDrop(batch.length, error)
            this.delay = this.baseDelay
            continue
          }
          this.onError(error, 0)
          this.delay = Math.min(this.maxDelay, Math.max(this.baseDelay, this.delay * 2))
          this.schedule(this.delay)
          return
        }
        this.releaseWaiters()
      }
    }
    this.inFlight = run().finally(() => {
      this.inFlight = undefined
      if (!this.closed && this.buffer.length > 0 && this.timer === undefined) this.schedule(this.delay)
    })
    await this.inFlight
    this.releaseWaiters()
    return this.buffer.length === 0
  }

  /**
   * Stop accepting work, drain what can be sent, and report the rest.
   *
   * Shutdown is not the place to retry forever: `maxCloseAttempts` immediate
   * passes, then any remaining items are reported as dropped and forgotten so
   * a failed sink cannot pin memory after the process has stopped listening.
   * @returns when the attempt finished.
   */
  async close(): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.closed = true
    if (this.inFlight !== undefined) await this.inFlight
    for (let attempt = 0; attempt < this.maxCloseAttempts && this.buffer.length > 0; attempt++) {
      const before = this.buffer.length
      await this.flush()
      if (this.buffer.length === before) break
    }
    if (this.buffer.length > 0) {
      this.recordDrop(this.buffer.length, new Error(this.options.leftoverMessage ?? 'deferred work remains unsent at close'))
      this.buffer.length = 0
      this.bytes = 0
    }
    if (this.waiters.length > 0) {
      const waiting = this.waiters.length
      for (const waiter of this.waiters) waiter.resolve(false)
      this.waiters.length = 0
      this.recordDrop(waiting, new Error(this.options.leftoverMessage ?? 'deferred work remains unsent at close'))
    }
    this.reportBacklog()
  }

  /** Whether one more item of this size fits both bounds. */
  private fits(size: number): boolean {
    return this.buffer.length < this.maxRecords && this.bytes + size <= this.maxBytes
  }

  /** Put an item in the buffer and arm the timer. */
  private accept(item: T, size: number): void {
    this.buffer.push({ item, bytes: size })
    this.bytes += size
    this.reportBacklog()
    this.schedule(this.flushMs)
  }

  /** Admit waiters in arrival order while there is room. */
  private releaseWaiters(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters[0]
      if (next === undefined || !this.fits(next.bytes)) return
      this.waiters.shift()
      next.resolve(true)
      this.buffer.push({ item: next.item, bytes: next.bytes })
      this.bytes += next.bytes
    }
    this.reportBacklog()
  }

  /** Remove the sent front batch and release its byte budget. */
  private remove(count: number): void {
    const removed = this.buffer.splice(0, count)
    for (const entry of removed) this.bytes -= entry.bytes
    this.reportBacklog()
  }

  /** Count a drop and tell the error sink once. */
  private recordDrop(count: number, error: unknown): void {
    this.dropped += count
    this.onError(error, count)
  }

  /** Arm the automatic drain if nobody owns it. */
  private schedule(delayMs: number): void {
    if (this.closed || this.timer !== undefined || this.inFlight !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.flush()
    }, delayMs)
    this.timer.unref?.()
  }

  /** Fire the high-water callback only on a crossing, not on every push. */
  private reportBacklog(): void {
    const records = this.buffer.length + this.waiters.length
    const ratio = Math.max(records / Math.max(1, this.maxRecords), this.bytes / Math.max(1, this.maxBytes))
    const high = ratio >= this.highWaterRatio
    // The gauge must follow every push and drain, not only the two crossings,
    // but a no-change call (a flush's trailing release, say) is not a change.
    if (records !== this.reportedRecords || this.bytes !== this.reportedBytes) {
      this.reportedRecords = records
      this.reportedBytes = this.bytes
      this.onBacklogChange?.(records, this.bytes)
    }
    if (high === this.high) return
    this.high = high
    this.onBacklog?.(high, records, this.bytes)
  }

  /** Adapt the boolean/conditional result without forcing a promise on the hot path. */
  private acceptResult(value: boolean | Promise<boolean>): P extends 'block' ? Promise<boolean> : boolean {
    return value as P extends 'block' ? Promise<boolean> : boolean
  }
}
