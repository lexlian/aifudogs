// SPDX-License-Identifier: Apache-2.0
/**
 * Pre-verified snapshot installation (D32).
 *
 * **No timer, no source, no cache.** A poll on the request-serving process is a
 * cost paid by every request for a change that happens a few times a day, and
 * the signed gateway config bundle is the only budget transport: the bundle
 * authenticates the envelope, so the budget section arrives already verified.
 * The reloader validates the shape, orders the
 * generations monotonically and swaps a single immutable reference.
 *
 * The mechanics that matter more than the trigger:
 *
 * - **single-flight** — an install already running is joined, never duplicated,
 *   and a newer request arriving meanwhile is coalesced into one trailing
 *   install rather than dropped;
 * - **validate → swap** — a bad snapshot is refused whole and the previous
 *   generation stays;
 * - **immutable generations** — a request reads one snapshot end to end;
 * - **monotonic** — a generation not greater than the current one is ignored,
 *   so an out-of-order delivery cannot regress a raised limit.
 *
 * On failure the last good snapshot stays, the failure is reported, and the
 * snapshot's age is exposed so the console can render **stale** rather than
 * fresh. Before the first successful install there is no snapshot to keep, so
 * a refusal reports `reason: 'invalid'` with `stale: false`: nothing exists
 * that could be stale.
 */

import type { BudgetSnapshot } from './snapshot.ts'
import { validateSnapshot } from './snapshot.ts'

/** What caused an install. Telemetry and logs only — behaviour is identical. */
export type ReloadTrigger = 'startup' | 'sighup' | 'event' | 'resync' | 'manual'

/** One install attempt's outcome. */
export interface ReloadOutcome {
  /** Whether a newer, verified snapshot became current. */
  readonly applied: boolean
  /** A stable reason code: `applied`, `up-to-date`, `invalid`, `none`. */
  readonly reason: string
  /** The current generation after the attempt, when one exists. */
  readonly generation?: number
  /** Where the current snapshot came from. */
  readonly source?: 'control'
  /**
   * Whether a previously good snapshot is still in use because this attempt
   * failed.
   *
   * `true` means exactly that: an install failed and the generation already
   * serving is the one from before, so its age is the staleness the console
   * renders. It is `false` on success and on `up-to-date`, and it is also
   * `false` when a refusal has no prior snapshot to fall back on — `current()`
   * is `undefined` there, and the refusal is reported by `reason: 'invalid'`
   * alone, because no snapshot exists that could be stale.
   */
  readonly stale: boolean
}

/** The options a reloader is built with. */
export interface BudgetReloaderOptions {
  /** The clock; defaults to the wall clock. */
  readonly now?: () => Date
  /**
   * Report a failed load.
   *
   * The callback is for metrics and logs; it cannot change the decision to keep
   * the last good snapshot.
   */
  readonly onError?: (error: Error, trigger: ReloadTrigger) => void
}

/** The snapshot reloader. */
export class BudgetReloader {
  private readonly options: BudgetReloaderOptions
  private snapshot: BudgetSnapshot | undefined
  private loadedAt: number | undefined
  private lastError: Error | undefined
  private inflight: Promise<ReloadOutcome> | undefined
  /** The newest install requested while another was in flight. */
  private trailing: { readonly snapshot: BudgetSnapshot; readonly trigger: ReloadTrigger } | undefined
  /** Callers coalesced into {@link trailing}; each observes that install's outcome. */
  private trailingCallers: Array<{
    readonly resolve: (outcome: ReloadOutcome) => void
    readonly reject: (error: unknown) => void
  }> = []

  constructor(options: BudgetReloaderOptions) {
    this.options = options
  }

  /** The current immutable snapshot, or `undefined` before the first install. */
  current(): BudgetSnapshot | undefined {
    return this.snapshot
  }

  /** The current generation, or `undefined`. */
  generation(): number | undefined {
    return this.snapshot?.generation
  }

  /** How long the current snapshot has been loaded, in seconds. */
  ageSeconds(): number | undefined {
    if (this.loadedAt === undefined) return undefined
    return Math.max(0, ((this.options.now?.() ?? new Date()).getTime() - this.loadedAt) / 1000)
  }

  /** The most recent load failure, kept until a later load succeeds. */
  lastFailure(): Error | undefined {
    return this.lastError
  }

  /**
   * Check a snapshot that will be installed by {@link installVerified}.
   *
   * The gateway bundle installer preflights every section before committing
   * any, so an invalid budget must be refused while the previous snapshot still
   * serves. This performs the shape validation and reports the reason; it
   * never swaps the snapshot.
   * @param snapshot - the budget section document.
   * @returns `ok` or the validator's reason.
   */
  preflightVerified(snapshot: BudgetSnapshot): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const validated = validateSnapshot(snapshot)
    return validated.ok ? { ok: true } : { ok: false, reason: validated.reason }
  }

  /**
   * Install a snapshot that was already authenticated by the enclosing gateway
   * config bundle (decision 17).
   *
   * The envelope's outer signature is the trust root, so this path skips any
   * inner verification; the snapshot is still validated (shape and internal
   * consistency), ordered monotonically and swapped as one reference.
   *
   * A call made while another install is running is coalesced: the newest
   * pending snapshot runs once after it, and this promise resolves with that
   * trailing install's outcome.
   * @param snapshot - the already-verified budget section document.
   * @param trigger - what asked for the install; telemetry only.
   * @returns the outcome; only `applied: true` swapped the current snapshot.
   */
  async installVerified(snapshot: BudgetSnapshot, trigger: ReloadTrigger = 'manual'): Promise<ReloadOutcome> {
    return this.singleFlight(snapshot, trigger)
  }

  /** Validate, order and swap one snapshot. */
  private async install(snapshot: BudgetSnapshot, trigger: ReloadTrigger): Promise<ReloadOutcome> {
    const validated = validateSnapshot(snapshot)
    if (!validated.ok) {
      const failure = new Error(`the budget snapshot was refused: ${validated.reason}`)
      this.lastError = failure
      this.options.onError?.(failure, trigger)
      const previous = this.snapshot
      return {
        applied: false,
        reason: 'invalid',
        ...(previous !== undefined ? { generation: previous.generation, source: 'control' as const } : {}),
        // Stale describes the snapshot still in use; with none installed the
        // refusal is `reason: 'invalid'` and nothing is stale.
        stale: previous !== undefined,
      }
    }
    if (this.snapshot !== undefined && validated.snapshot.generation <= this.snapshot.generation) {
      return {
        applied: false,
        reason: 'up-to-date',
        generation: this.snapshot.generation,
        source: 'control' as const,
        stale: false,
      }
    }

    this.snapshot = validated.snapshot
    this.loadedAt = (this.options.now?.() ?? new Date()).getTime()
    this.lastError = undefined
    return {
      applied: true,
      reason: 'applied',
      generation: validated.snapshot.generation,
      source: 'control' as const,
      stale: false,
    }
  }

  /**
   * Run an install, joining the one already in flight.
   *
   * A request that arrives mid-install is coalesced, not dropped: only the
   * newest pending snapshot is remembered and it runs once more after the
   * in-flight install settles, so a newer generation is never lost. An older
   * request superseded before it ran is answered by that newer one, which is
   * the state the source delivered last.
   */
  private singleFlight(snapshot: BudgetSnapshot, trigger: ReloadTrigger): Promise<ReloadOutcome> {
    if (this.inflight !== undefined) {
      this.trailing = { snapshot, trigger }
      return new Promise<ReloadOutcome>((resolve, reject) => {
        this.trailingCallers.push({ resolve, reject })
      })
    }
    const promise = this.install(snapshot, trigger).finally(() => {
      this.inflight = undefined
      this.drainTrailing()
    })
    this.inflight = promise
    return promise
  }

  /** Install the newest coalesced request, if one was queued. */
  private drainTrailing(): void {
    const next = this.trailing
    if (next === undefined) return
    const callers = this.trailingCallers
    this.trailing = undefined
    this.trailingCallers = []
    const promise = this.singleFlight(next.snapshot, next.trigger)
    for (const caller of callers) promise.then(caller.resolve, caller.reject)
  }
}
