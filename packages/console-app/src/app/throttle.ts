// SPDX-License-Identifier: Apache-2.0
/**
 * A leading-and-trailing throttle: at most one call per window.
 *
 * The console's live channel fires on every reconnect and every event. Each
 * invalidation refetches the session and audit queries, and every successful
 * `audit:read` refetch is an admin audit row. Bursts must therefore collapse
 * into one refresh, not one refresh per notification.
 */

export interface Throttle {
  /** Offer a callback; it runs now, or at the end of the current window. */
  readonly trigger: (run: () => void) => void
  /** Cancel a pending trailing call (e.g. when the shell unmounts). */
  readonly dispose: () => void
}

/** Build a throttle over an injected clock and timer functions. */
export function createThrottle(
  windowMs: number,
  clock: {
    readonly now: () => number
    readonly set: (fn: () => void, delay: number) => unknown
    readonly clear: (handle: unknown) => void
  } = {
    now: () => Date.now(),
    set: (fn, delay) => setTimeout(fn, delay),
    clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
): Throttle {
  let last = Number.NEGATIVE_INFINITY
  let timer: unknown
  let trailing: (() => void) | undefined

  return {
    trigger(run) {
      const elapsed = clock.now() - last
      if (elapsed >= windowMs) {
        last = clock.now()
        run()
        return
      }
      // Only one trailing call per window: a storm of events cannot queue an
      // unbounded series of refetches.
      trailing = run
      if (timer === undefined) {
        timer = clock.set(() => {
          timer = undefined
          last = clock.now()
          const next = trailing
          trailing = undefined
          next?.()
        }, windowMs - elapsed)
      }
    },
    dispose() {
      if (timer !== undefined) clock.clear(timer)
      timer = undefined
      trailing = undefined
    },
  }
}
