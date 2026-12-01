// SPDX-License-Identifier: Apache-2.0
/**
 * A shutdown that cannot outlive its grace window.
 *
 * `SIGTERM` used to run the drain and then the dispose chain with no overall
 * bound: each step had its own timeout, and a large audit backlog could keep
 * `flushAudit` busy long past the `/drain` contract (`graceMs: 30000`). In the
 * measured case the process was still alive more than two minutes after the
 * signal and only a second signal stopped it.
 *
 * The signal path now has a single deadline. `drain` still flushes what fits,
 * and the deadline is the hard stop: when it wins, the remainder is reported
 * (what stayed unwritten, not "clean") and the process exits non-zero. A
 * second signal exits immediately in `runServe`; this helper owns the first.
 */

/** What a bounded shutdown observed. */
export type ShutdownOutcome = 'clean' | 'failed' | 'timed-out'

/** The unwritten work the deadline interrupted. */
export interface ShutdownRemainder {
  readonly records: number
  readonly bytes: number
  readonly dropped: number
}

/** The seams {@link shutdownWithDeadline} is composed with. */
export interface ShutdownDeadlineOptions {
  /** The overall bound, matching the drain contract. */
  readonly graceMs: number
  /** Stop admission and flush what fits. */
  readonly drain: () => Promise<unknown>
  /** Release every fiber after the drain. */
  readonly dispose: () => Promise<void>
  /** What the deadline interrupted; called only when it wins. */
  readonly remainder: () => ShutdownRemainder
  /** Report one line. `runServe` sends it to stderr. */
  readonly report: (text: string) => void
  /** The hard stop. Injected so a test never kills the runner. */
  readonly exit: (code: number) => void
  /** Timers, injected for a deterministic test. */
  readonly setTimer?: (fn: () => void, ms: number) => { readonly clear: () => void }
}

/**
 * Run the shutdown chain under one deadline.
 *
 * The timer is cleared once the work settles, so a clean stop leaves no
 * reference behind. A rejection from `drain`/`dispose` is reported and treated
 * as a failure (non-zero exit) rather than an unhandled rejection.
 * @param options - the work, the deadline and the reporting seams.
 * @returns which path won.
 */
export async function shutdownWithDeadline(options: ShutdownDeadlineOptions): Promise<ShutdownOutcome> {
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return { clear: () => clearTimeout(timer) }
  })
  let timer: { readonly clear: () => void } | undefined
  const deadline = new Promise<'timed-out'>(resolve => {
    timer = setTimer(() => resolve('timed-out'), Math.max(0, options.graceMs))
  })
  const work: Promise<ShutdownOutcome> = (async () => {
    try {
      await options.drain()
      await options.dispose()
      return 'clean' as const
    } catch (error) {
      options.report(`shutdown failed: ${error instanceof Error ? error.message : String(error)}`)
      return 'failed' as const
    }
  })()
  const outcome = await Promise.race([work, deadline])
  timer?.clear()

  if (outcome === 'clean') return 'clean'
  if (outcome === 'failed') {
    options.exit(1)
    return 'failed'
  }
  const remainder = options.remainder()
  options.report(
    `shutdown exceeded its ${options.graceMs} ms grace window; `
    + `${remainder.records} audit record(s) / ${remainder.bytes} B remain unwritten`
    + (remainder.dropped > 0 ? `, ${remainder.dropped} dropped` : ''),
  )
  options.exit(1)
  return 'timed-out'
}
