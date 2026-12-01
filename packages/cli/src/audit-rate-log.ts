// SPDX-License-Identifier: Apache-2.0
/**
 * Rate-limited reporting for audit writer drops.
 *
 * The deferred writer reports every refused record through `onError`. Under
 * overload that is one report *per record*, and the shared error sink attaches
 * a stack trace to each one — two lines per drop, 174 MB of log in 30 s in the
 * measured incident. The amplification makes the outage harder to read than
 * the outage itself.
 *
 * This seam keeps the record counters (the deferred writer's own `dropped`, the
 * `gateway_audit_dropped_records_total` metric) exactly as they were and only
 * bounds the *logging*: the first drop in a window is reported at once, later
 * drops accumulate, and one structured line per interval carries the total.
 * A write failure that dropped nothing is a fault, not overload, so it is
 * still reported immediately.
 *
 * There is deliberately no stack here. A drop is a policy outcome with a
 * known cause (the buffer was full), not an exception that needs a trace.
 */

/** The structured line a drop report emits. */
export interface AuditDropLine {
  readonly type: 'audit'
  readonly event: 'records-dropped' | 'write-failed'
  /** Records lost, counted over the whole window. */
  readonly dropped: number
  /** Buffer depth when the line was emitted. */
  readonly buffered: number
  /** The writer's message; never a stack trace. */
  readonly message: string
  /** The interval this line covers, when it covers more than one drop event. */
  readonly windowMs?: number
  /** The facade keeps legacy lines flat. */
  readonly [key: string]: unknown
}

/** The seams {@link createAuditDropLog} is composed with. */
export interface AuditDropLogOptions {
  /** Emit one line. The caller attaches its logger/level. */
  readonly emit: (line: AuditDropLine) => void
  /** The current buffer depth, reported with every line. */
  readonly buffered: () => number
  /** At most one line per interval; defaults to {@link AUDIT_DROP_LOG_INTERVAL_MS}. */
  readonly intervalMs?: number
  /** The clock; defaults to the wall clock. */
  readonly now?: () => number
}

/** Five seconds: enough lines to see a sustained overload, few enough to read. */
export const AUDIT_DROP_LOG_INTERVAL_MS = 5_000

/** The rate-limited reporter. */
export interface AuditDropLog {
  /**
   * Record one writer report.
   * @param error - the writer's cause; only its message is used.
   * @param dropped - records this event lost; `0` means a write failure.
   */
  record(error: unknown, dropped: number): void
  /** Emit any accumulated count (drain/close), so the tail is not silent. */
  flush(): void
  /** Drops counted since the last emitted line. */
  pending(): number
}

/** A bounded human message for a thrown value. */
function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Build the rate-limited drop reporter.
 * @param options - the emitter, buffer depth and interval.
 * @returns the reporter.
 */
export function createAuditDropLog(options: AuditDropLogOptions): AuditDropLog {
  const intervalMs = options.intervalMs ?? AUDIT_DROP_LOG_INTERVAL_MS
  const now = options.now ?? (() => Date.now())
  let pending = 0
  let windowStart = now()
  let emitted = false
  let lastMessage = ''

  const emitWindow = (message: string, at: number): void => {
    const line: AuditDropLine = {
      type: 'audit',
      event: 'records-dropped',
      dropped: pending,
      buffered: options.buffered(),
      message,
      ...(now() - windowStart > 0 ? { windowMs: now() - windowStart } : {}),
    }
    pending = 0
    windowStart = at
    emitted = true
    options.emit(line)
  }

  return {
    record(error, dropped): void {
      if (dropped <= 0) {
        // A failed write with nothing lost: a real fault, report it now.
        options.emit({
          type: 'audit',
          event: 'write-failed',
          dropped: 0,
          buffered: options.buffered(),
          message: messageOf(error),
        })
        return
      }
      pending += dropped
      lastMessage = messageOf(error)
      const at = now()
      // The first drop is visible immediately; the rest wait for the interval.
      if (!emitted || at - windowStart >= intervalMs) emitWindow(lastMessage, at)
    },
    flush(): void {
      if (pending === 0) return
      emitWindow(`${lastMessage} (reported at drain)`, now())
    },
    pending(): number {
      return pending
    },
  }
}
