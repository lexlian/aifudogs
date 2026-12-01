// SPDX-License-Identifier: Apache-2.0
/**
 * Single-flight (D-C5).
 *
 * Without it, a cache expiry on a hot key becomes a provider incident: N
 * identical concurrent requests all miss at the same instant and all call the
 * provider. The first caller leads; the rest await its result.
 *
 * Two rules keep the mitigation from becoming its own outage:
 *
 * 1. **A failure is shared, not retried per waiter.** Every follower sees the
 *    leader's failure, so a failing provider is called once, not N times.
 * 2. **A waiter is never trapped.** A leader that takes longer than the
 *    deadline is abandoned: the follower runs the work itself rather than
 *    hanging behind a stuck upstream. A second provider call beats a request
 *    that never completes.
 *
 * `begin()` rather than `run()` because the leader is **streaming**: it cannot
 * hand the group a promise that resolves only after it has buffered, or it
 * would have to buffer before writing the first byte. The leader streams
 * to its own client and hands the group the finished chunk list.
 */

/** What a caller gets when it joins a key. */
export type FlightTicket<T> =
  | {
    /** This caller runs the work and must publish the outcome. */
    readonly role: 'leader'
    /** Publish the result; resolves every follower. */
    complete(value: T | undefined): void
    /** Publish a failure; rejects every follower. */
    fail(error: unknown): void
  }
  | {
    /** A leader is already running; await its result. */
    readonly role: 'follower'
    /** The leader's result, or `undefined` if the leader timed out or failed. */
    readonly result: Promise<T | undefined>
  }

/** The options a single-flight takes. */
export interface SingleFlightOptions {
  /** How long a follower waits before giving up. Defaults to 30 s. */
  readonly timeoutMs?: number
  /** The timer, injectable for tests. */
  readonly setTimeoutFn?: (fn: () => void, ms: number) => unknown
  readonly clearTimeoutFn?: (handle: unknown) => void
}

/** One in-flight record. */
interface Inflight<T> {
  readonly promise: Promise<T | undefined>
  resolve(value: T | undefined): void
}

/**
 * One in-flight computation per key.
 *
 * A class rather than a module-level map: the store it deduplicates is
 * per-deployment, and a test needs its own instance with its own clock.
 */
export class SingleFlight<T> {
  private readonly inflight = new Map<string, Inflight<T>>()
  private readonly timeoutMs: number
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown
  private readonly clearTimeoutFn: (handle: unknown) => void

  constructor(options: SingleFlightOptions = {}) {
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 30_000)
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
    this.clearTimeoutFn = options.clearTimeoutFn ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /**
   * Join a key: lead when nothing is in flight, follow when something is.
   * @param key - the cache key the work belongs to.
   * @returns a leader ticket or a follower ticket.
   */
  begin(key: string): FlightTicket<T> {
    const existing = this.inflight.get(key)
    if (existing !== undefined) {
      return {
        role: 'follower',
        // A timed-out follower releases the key too: SingleFlight owns the
        // deadline for both sides, so a hung leader cannot poison it.
        result: this.awaitOrAbandon(existing.promise, () => this.releaseIfCurrent(key, existing)),
      }
    }
    let resolve!: (value: T | undefined) => void
    const promise = new Promise<T | undefined>((settle) => {
      resolve = settle
    })
    const record: Inflight<T> = { promise, resolve }
    this.inflight.set(key, record)
    const release = (): void => this.releaseIfCurrent(key, record)
    return {
      role: 'leader',
      complete: (value: T | undefined) => {
        release()
        resolve(value)
      },
      fail: () => {
        release()
        // A failed leader publishes absence: followers dispatch independently
        // rather than repeating the leader's failure, which a request cache
        // must never propagate as a cached answer.
        resolve(undefined)
      },
    }
  }

  /**
   * Delete `record` from `key` only if it is still the in-flight record.
   * A superseded leader or an abandoned follower must not drop the record
   * that replaced the one it joined.
   */
  private releaseIfCurrent(key: string, record: Inflight<T>): void {
    if (this.inflight.get(key) === record) this.inflight.delete(key)
  }

  /**
   * Wait for a leader, giving up at the deadline.
   * @param promise - the leader's result.
   * @param release - identity-checked release of the joined record on timeout.
   * @returns the result, or `undefined` when the deadline passes.
   */
  private awaitOrAbandon(
    promise: Promise<T | undefined>,
    release: () => void,
  ): Promise<T | undefined> {
    return new Promise<T | undefined>((resolve) => {
      let settled = false
      const timer = this.setTimeoutFn(() => {
        if (settled) return
        settled = true
        // Abandoning frees the key: the next `begin(k)` becomes leader rather
        // than joining a record nobody will ever settle.
        release()
        resolve(undefined)
      }, this.timeoutMs)
      promise.then((value) => {
        if (settled) return
        settled = true
        this.clearTimeoutFn(timer)
        resolve(value)
      }, () => {
        if (settled) return
        settled = true
        this.clearTimeoutFn(timer)
        resolve(undefined)
      })
    })
  }

  /**
   * How many keys are in flight.
   * @internal — no production caller; tested in `cache/tests/single-flight-misses.spec.ts`.
   */
  size(): number {
    return this.inflight.size
  }
}
