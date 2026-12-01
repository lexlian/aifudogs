// SPDX-License-Identifier: Apache-2.0
/**
 * The per-target cooldown (D72).
 *
 * A cooldown takes one target out of every pick for a window. It is the
 * mechanism that makes D67's "a 429 never fails over" coherent: the current
 * request retries against the same target, and the *next* request starts
 * somewhere else instead of paying the backoff the previous one already
 * learned.
 *
 * Four invariants shape the implementation:
 *
 * 1. **A lone candidate is never cooled.** {@link TargetCooldown.selectable}
 *    returns the original list whenever filtering would empty it. The gateway
 *    is local-first; benching the only candidate turns a provider's 429 into a
 *    total outage. LiteLLM regressed on this twice before stating it plainly.
 * 2. **The provider's `Retry-After` wins**, capped at a sane maximum so a
 *    hostile header cannot bench a target for a day. Without a header the
 *    configured window (60 s by default) applies.
 * 3. **Expiry is the release mechanism.** A cooled target returns to the
 *    candidate set when the window expires — no probe request, no half-open
 *    state to maintain.
 * 4. **The clock is injected.** Every decision is a pure function of the store
 *    and `now()`, so the suite is deterministic and a fleet can share one
 *    absolute deadline through the state service (see {@link CooldownStore}).
 *
 * The module is deliberately decoupled from the registry: a target is anything
 * with an `id` string, so `routing` gains no new dependency for this feature.
 */

/** A value that may be awaited. */
export type CooldownAwaitable<T> = T | Promise<T>

/** The cooldown window when the provider sends no `Retry-After`. */
export const DEFAULT_COOLDOWN_WINDOW_MS = 60_000

/** The largest cooldown a provider may request; 15 minutes. */
export const DEFAULT_COOLDOWN_MAX_MS = 900_000

/**
 * The shared store the cooldown is persisted in.
 *
 * Semantics are those of a TTL key/value store, and the value is the **absolute
 * expiry** (epoch milliseconds) rather than a duration: every instance must
 * agree on when the target returns, so two nodes with different arrival times
 * do not bench it for two different windows.
 *
 * A Redis implementation (owned by the state service, not this package) is:
 *
 * ```ts
 * const get = async (id: string) => {
 *   const value = await client.get(`aifudogs:cooldown:${id}`)
 *   return value === null ? null : Number(value)
 * }
 * const set = async (id: string, expiresAt: number, ttlMs: number) => {
 *   await client.set(`aifudogs:cooldown:${id}`, String(expiresAt), 'PX', Math.max(1, ttlMs))
 * }
 * const del = async (id: string) => { await client.del(`aifudogs:cooldown:${id}`) }
 * ```
 *
 * The `ttlMs` argument exists precisely so a remote store can apply its own
 * expiry; a store that cannot (such as {@link MemoryCooldownStore}) may ignore
 * it and compare `expiresAt` on read. Never store a duration.
 */
export interface CooldownStore {
  /** The target's expiry in epoch milliseconds, or `null` when absent. */
  get(targetId: string): CooldownAwaitable<number | null>
  /**
   * Persist an absolute expiry.
   * @param targetId - the target.
   * @param expiresAt - the epoch-millisecond deadline.
   * @param ttlMs - the remaining lifetime, for stores that expire keys themselves.
   */
  set(targetId: string, expiresAt: number, ttlMs: number): CooldownAwaitable<void>
  /** Remove the target immediately (used by `release` and by expiry pruning). */
  delete(targetId: string): CooldownAwaitable<void>
}

/** The options a {@link MemoryCooldownStore} is built with. */
export interface MemoryCooldownStoreOptions {
  /**
   * The clock used to evaluate expiry; defaults to `Date.now`.
   * Pass the same clock the cooldown uses when one is injected.
   */
  readonly now?: () => number
}

/**
 * The in-process store: one `Map`, no timers.
 *
 * Expiry is evaluated lazily on read — a few cooled targets do not justify a
 * timer that keeps the process alive, and a read is exactly when the answer
 * matters. This is the single-binary and test store; a fleet uses a Redis
 * implementation of {@link CooldownStore} from the state service.
 */
export class MemoryCooldownStore implements CooldownStore {
  private readonly entries = new Map<string, number>()
  private readonly now: () => number

  constructor(options: MemoryCooldownStoreOptions = {}) {
    this.now = options.now ?? Date.now
  }

  get(targetId: string): number | null {
    const expiresAt = this.entries.get(targetId)
    if (expiresAt === undefined) return null
    if (expiresAt <= this.now()) {
      this.entries.delete(targetId)
      return null
    }
    return expiresAt
  }

  set(targetId: string, expiresAt: number, _ttlMs: number): void {
    this.entries.set(targetId, expiresAt)
  }

  delete(targetId: string): void {
    this.entries.delete(targetId)
  }

  /** Drop every entry; used by tests and by {@link TargetCooldown.clear}. */
  clear(): void {
    this.entries.clear()
  }

  /** How many live entries the store holds; expires pruned on access only. */
  get size(): number {
    return this.entries.size
  }
}

/**
 * The minimal structural shape of a candidate the cooldown can filter.
 *
 * A `ModelDescriptor` satisfies it (it has `id`); so does `{ id }` built from
 * `provider:model` — see {@link cooldownTargetId}. The cooldown never imports
 * the registry's types.
 */
export interface CooldownTarget {
  /** The target id: a descriptor id, or `provider:model`. */
  readonly id: string
}

/** Build the canonical target id for a provider/model pair. */
export function cooldownTargetId(provider: string, model: string): string {
  return `${provider}:${model}`
}

/** The options {@link TargetCooldown} is built with. */
export interface TargetCooldownOptions {
  /** The shared store; defaults to a fresh {@link MemoryCooldownStore}. */
  readonly store?: CooldownStore
  /** The clock, in epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number
  /** The window used when no `Retry-After` arrives; defaults to {@link DEFAULT_COOLDOWN_WINDOW_MS}. */
  readonly windowMs?: number
  /** The largest window any provider may request; defaults to {@link DEFAULT_COOLDOWN_MAX_MS}. */
  readonly maxWindowMs?: number
}

/** What triggered a cooldown. */
export interface CoolOptions {
  /** The provider's `Retry-After`, already parsed to milliseconds. It wins over `windowMs`. */
  readonly retryAfterMs?: number
  /** A one-off window for this call, overriding the configured default. */
  readonly windowMs?: number
}

/**
 * The per-target cooldown.
 *
 * Compose it once per process (or once per request scope sharing a store) and
 * pass the same store to every instance that must agree. Every method is async
 * because the store may be remote.
 */
export class TargetCooldown {
  private readonly store: CooldownStore
  private readonly now: () => number
  private readonly windowMs: number
  private readonly maxWindowMs: number
  /** Keys written by this instance, so `clear()` can remove them from a shared store. */
  private readonly touched = new Set<string>()

  constructor(options: TargetCooldownOptions = {}) {
    this.now = options.now ?? Date.now
    this.store = options.store ?? new MemoryCooldownStore({ now: this.now })
    this.windowMs = options.windowMs ?? DEFAULT_COOLDOWN_WINDOW_MS
    this.maxWindowMs = options.maxWindowMs ?? DEFAULT_COOLDOWN_MAX_MS
  }

  /**
   * Cool a target for the provider's `Retry-After`, or the configured window.
   *
   * A second cooldown never shortens an existing one: the later expiry wins, so
   * a short retry of one request cannot un-bench a target another request has
   * already observed to be saturated.
   * @param targetId - the target id.
   * @param options - the provider's delay and a per-call window.
   * @returns the absolute expiry in epoch milliseconds; `now()` when nothing cooled.
   */
  async cool(targetId: string, options: CoolOptions = {}): Promise<number> {
    const requested = options.retryAfterMs ?? options.windowMs ?? this.windowMs
    const capped = Math.min(requested, this.maxWindowMs)
    const now = this.now()
    if (!Number.isFinite(capped) || capped <= 0) return now

    const proposed = now + Math.round(capped)
    const existing = await this.store.get(targetId)
    const expiresAt = existing !== null && existing > proposed ? existing : proposed
    await this.store.set(targetId, expiresAt, Math.max(1, expiresAt - now))
    this.touched.add(targetId)
    return expiresAt
  }

  /**
   * Whether the target is cooling.
   * @param targetId - the target id.
   * @param at - the evaluation time; defaults to `now()`.
   */
  async isCooling(targetId: string, at: number = this.now()): Promise<boolean> {
    return await this.remainingMs(targetId, at) > 0
  }

  /**
   * The remaining cooldown in milliseconds, `0` when the target is selectable.
   * An expired entry is pruned on read, so the store does not retain it until
   * a remote TTL fires.
   * @param targetId - the target id.
   * @param at - the evaluation time; defaults to `now()`.
   */
  async remainingMs(targetId: string, at: number = this.now()): Promise<number> {
    const expiresAt = await this.store.get(targetId)
    if (expiresAt === null) return 0
    const remaining = expiresAt - at
    if (remaining <= 0) {
      await this.store.delete(targetId)
      this.touched.delete(targetId)
      return 0
    }
    return remaining
  }

  /**
   * Release a target early; the next pick may choose it again.
   * @param targetId - the target id.
   */
  async release(targetId: string): Promise<void> {
    await this.store.delete(targetId)
    this.touched.delete(targetId)
  }

  /**
   * Release every target this instance cooled.
   *
   * A shared store may also hold keys written by another instance; those are
   * that instance's to clear, or the state service's to sweep by prefix.
   */
  async clear(): Promise<void> {
    for (const targetId of [...this.touched]) await this.store.delete(targetId)
    this.touched.clear()
  }

  /**
   * The candidates that may be picked, dropping cooling targets.
   *
   * **The list is never emptied.** If every candidate is cooling the original
   * list is returned unchanged — a lone candidate is never benched, because
   * turning a provider's 429 into a total outage is worse than one more try.
   * @param candidates - the ordered candidates.
   * @param at - the evaluation time; defaults to `now()`.
   * @returns a filtered list, or the original list when filtering would empty it.
   */
  async selectable<C extends CooldownTarget>(
    candidates: readonly C[],
    at: number = this.now(),
  ): Promise<readonly C[]> {
    if (candidates.length <= 1) return candidates
    const verdicts = await Promise.all(candidates.map(candidate => this.isCooling(candidate.id, at)))
    const selectable = candidates.filter((_candidate, index) => verdicts[index] !== true)
    return selectable.length === 0 ? candidates : selectable
  }
}
