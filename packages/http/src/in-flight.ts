// SPDX-License-Identifier: Apache-2.0
/**
 * In-flight accounting.
 *
 * A drain that cannot count the requests it is still serving cannot wait for
 * them, so `/drain` used to answer `inFlight: 0` no matter what was running and
 * a rolling deploy dropped streams. The gate below is the counter and the
 * wait: every data-plane handler enters it on admission and leaves it in a
 * `finally`, so a streaming request is still counted while its body runs.
 *
 * The wait is a promise, not a poll, and its deadline is the caller's grace
 * window. A timed-out wait reports the requests that were still running; it
 * never claims a clean drain.
 */

/** What a drain wait observed. */
export interface DrainResult {
  /** Whether every tracked request settled inside the grace window. */
  readonly drained: boolean
  /** The requests still running when the wait ended (`0` when `drained`). */
  readonly inFlight: number
  /** How long the wait took. */
  readonly waitedMs: number
}

/** Options for {@link InFlightGate}. */
export interface InFlightGateOptions {
  /** The clock, injected so a test can assert timings without waiting. */
  readonly now?: () => number
}

/**
 * The number of requests the data plane is serving, and the wait for zero.
 *
 * The gate is deliberately not a rate limiter and holds no queue: it counts
 * requests that are already admitted, so it can never refuse one. The refusal
 * of *new* requests during a drain is the server's readiness check, not the
 * gate's.
 */
export class InFlightGate {
  private active = 0
  private readonly idleWaiters = new Set<() => void>()
  private readonly now: () => number

  constructor(options: InFlightGateOptions = {}) {
    this.now = options.now ?? (() => Date.now())
  }

  /** The requests currently being served. */
  get inFlight(): number {
    return this.active
  }

  /** Count a request as admitted. */
  enter(): void {
    this.active++
  }

  /**
   * Count a request as settled, and release the waiters when it was the last.
   *
   * Called from a `finally`, so an error or a client disconnect decrements the
   * counter exactly once. A stray `leave()` is ignored rather than driving the
   * count negative.
   */
  leave(): void {
    if (this.active === 0) return
    this.active--
    if (this.active !== 0) return
    for (const notify of this.idleWaiters) notify()
    this.idleWaiters.clear()
  }

  /**
   * Wait until no request is in flight, or until the grace window expires.
   * @param timeoutMs - the grace window; `0` reports the current count at once.
   * @returns what the wait observed.
   */
  async waitForIdle(timeoutMs: number): Promise<DrainResult> {
    const startedAt = this.now()
    if (this.active === 0) return { drained: true, inFlight: 0, waitedMs: 0 }
    const grace = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 0
    const idle = await new Promise<boolean>((resolve) => {
      let settled = false
      const timers: { handle?: ReturnType<typeof setTimeout> } = {}
      const finish = (reachedIdle: boolean): void => {
        if (settled) return
        settled = true
        this.idleWaiters.delete(onIdle)
        if (timers.handle !== undefined) clearTimeout(timers.handle)
        resolve(reachedIdle)
      }
      const onIdle = (): void => finish(true)
      this.idleWaiters.add(onIdle)
      timers.handle = setTimeout(() => finish(false), grace)
    })
    return { drained: idle, inFlight: this.active, waitedMs: this.now() - startedAt }
  }
}
