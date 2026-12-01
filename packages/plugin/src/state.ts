// SPDX-License-Identifier: Apache-2.0
/**
 * The durable-state boundary.
 *
 * No gateway plugin holds mutable state. Counters, budget buckets, and usage
 * sinks live behind an injected service interface, so the same plugin runs
 * against an in-memory store in development, a Redis store in a cluster, and a
 * no-op store in the single-binary tier where nothing needs to be durable.
 */

import { GatewayError } from '@aifudogs/gateway-core'

/** A value that may be awaited. */
export type Awaitable<T> = T | Promise<T>

/** A budget reservation held for one request. */
export interface BudgetReservation {
  /** The reservation's identifier. */
  readonly id: string
  /** The first budget scope it was taken against. */
  readonly scope: string
  /**
   * Every counter the reservation drew on, root→leaf plus the budget tag.
   *
   * A request must pass every applicable scope, so a reservation is over a
   * **set**. `scope` remains the first (the node path's root-most target) for
   * callers that only ever reserve one.
   */
  readonly scopes?: readonly string[]
  /** The reserved amount, replaced by the consumed amount when settled. */
  amount: number
  /** Whether the reservation has been settled or released. */
  settled: boolean
  /**
   * Whether the scope's used total is tracked for this reservation. A limit
   * can only be enforced when it is (the atomic reservation).
   */
  tracked?: boolean
  /** Each counter's used total after the reservation, keyed by counter. */
  readonly used?: Readonly<Record<string, number>>
  /**
   * The per-counter amount this reservation took (D-BILL-7).
   *
   * Spend, RPM and TPM counters can have different units in one reservation, so
   * settlement cannot assume one common amount.
   */
  readonly targets?: readonly ReservationTarget[]
}

/** What a counter measures (D-BILL-7). */
export type CounterDimension = 'spend' | 'rpm' | 'tpm'

/** One counter's reserved amount. */
export interface ReservationTarget {
  /** The counter key. */
  readonly key: string
  /** The amount reserved on this counter. */
  readonly amount: number
  /**
   * What the counter measures.
   *
   * Carried from the plan, because settlement needs it: a spend counter takes a
   * money delta, TPM a token delta and RPM keeps the admitted request. The
   * planner knew this and the reservation used to forget it, so settlement
   * re-derived the dimension by substring-matching the key of another package.
   */
  readonly dimension?: CounterDimension
}

/** One counter a multi-scope reservation draws on. */
export interface BudgetTarget {
  /** The counter key, usually {@link budgetKey} from `@aifudogs/gateway-budget`. */
  readonly key: string
  /** What the counter measures; carried onto the reservation for settlement. */
  readonly dimension?: CounterDimension
  /** The target's hard limit; absent means the counter is tracked but unlimited. */
  readonly limit?: number
  /** The amount for this counter; defaults to the call's common amount. */
  readonly amount?: number
  /** This counter's TTL in seconds; defaults to the call's common TTL. */
  readonly ttlSeconds?: number
  /**
   * Whether the reservation may hold less than {@link amount}.
   *
   * A spend counter is reserved against the request's worst case. When that
   * worst case does not fit the headroom left, a clamped target is granted the
   * headroom instead of refusing the request: a limit a single request can
   * never fill — or one smaller than the per-request bound — would otherwise be
   * unspendable. A counter with no headroom left still refuses, so a grant is
   * always positive.
   *
   * Absent, the reservation is all-or-nothing, which is what a rate counter
   * wants: a request over a per-minute token allowance is a 429, not a partial
   * admission.
   */
  readonly clamp?: boolean
}

/** The options a multi-scope reservation is taken with. */
export interface ReserveManyOptions {
  /** The reservation's TTL in seconds; defaults to one hour. */
  readonly ttlSeconds?: number
}

/** The options a reservation is taken with. */
export interface ReserveOptions {
  /**
   * The scope's hard limit. When the used total plus this reservation would
   * exceed it, the reservation is refused with `budget_exceeded`.
   */
  readonly limit?: number
  /** The reservation's TTL in seconds; defaults to one hour. */
  readonly ttlSeconds?: number
}

/**
 * The injected state interface every stateful plugin depends on.
 *
 * The interface is deliberately narrow: counters, budget reservations, and
 * the usage sink. Anything richer belongs in its own package behind its own
 * interface.
 *
 * `increment` and `get` are `Awaitable`, not strictly synchronous: the
 * in-memory store answers immediately, while a Redis-backed store answers
 * after a round trip. A plugin that must observe a counter it just
 * incremented awaits `get`.
 */
export interface StateService {
  /** Increment a counter. */
  increment(counter: string, by?: number): Awaitable<void>
  /** Read a counter. */
  get(counter: string): Awaitable<number>
  /**
   * Read a budget counter's used total.
   *
   * Distinct from {@link get}: a budget counter is charged by reservations,
   * not by `increment`. It exists so a console or a metric can report
   * consumption without taking a reservation.
   * @param key - the budget key.
   * @returns the used total, 0 when the key has never been charged.
   */
  used(key: string): Awaitable<number>
  /**
   * Reserve budget against a scope.
   * @param scope - the budget scope.
   * @param amount - the amount to reserve.
   * @param options - the scope's limit and the reservation TTL.
   * @returns the reservation.
   * @throws {GatewayError} `budget_exceeded` when the limit would be crossed.
   */
  reserve(scope: string, amount: number, options?: ReserveOptions): Promise<BudgetReservation>
  /**
   * Reserve against several scopes atomically.
   *
   * A request must pass every applicable budget — each ancestor node and its
   * budget tag — or none of them is charged. The check and the increments are
   * one atomic step: a refusal increments nothing, and the blocking target is
   * deterministic (`details.scope`).
   *
   * A {@link BudgetTarget.clamp | clamped} counter may be granted less than its
   * amount; every other counter is granted exactly what it was asked for.
   * @param targets - the counters to draw on.
   * @param amount - the amount to reserve.
   * @param options - the reservation TTL.
   * @returns the reservation, with every counter's post-reservation total and
   * the amount it actually granted (`targets[]`).
   * @throws {GatewayError} `budget_exceeded` when any limit would be crossed.
   */
  reserveMany(targets: readonly BudgetTarget[], amount: number, options?: ReserveManyOptions): Promise<BudgetReservation>
  /**
   * Settle a reservation with the amount actually consumed.
   *
   * For a single-unit reservation this is the common case. A mixed spend/RPM/
   * TPM reservation uses {@link settleByKey} so each counter receives its own
   * delta.
   * @param reservation - the reservation.
   * @param actual - the consumed amount.
   */
  settle(reservation: BudgetReservation, actual: number): Promise<void>
  /**
   * Settle each counter by its own delta (D-BILL-7).
   * @param reservation - the reservation.
   * @param deltas - the delta per counter key; an absent key is unchanged.
   */
  settleByKey(reservation: BudgetReservation, deltas: Readonly<Record<string, number>>): Promise<void>
  /**
   * Release a reservation without consuming it — an aborted request settles
   * its reservation rather than leaking it.
   * @param reservation - the reservation.
   */
  release(reservation: BudgetReservation): Promise<void>
}

/**
 * An in-memory state service.
 *
 * Counters and reservations live in process memory. It is the development
 * store and the single-binary tier's default; the cluster tier swaps in the
 * Redis implementation behind the same interface.
 * @returns the state service.
 */
export function createMemoryStateService(): StateService {
  const counters = new Map<string, number>()
  const reservations = new Map<string, BudgetReservation>()
  const used = new Map<string, number>()
  let sequence = 0

  return {
    increment(counter: string, by = 1): void {
      counters.set(counter, (counters.get(counter) ?? 0) + by)
    },
    get(counter: string): number {
      return counters.get(counter) ?? 0
    },
    used(key: string): number {
      return used.get(key) ?? 0
    },
    async reserve(scope: string, amount: number, options: ReserveOptions = {}): Promise<BudgetReservation> {
      const reservation = await this.reserveMany(
        [{ key: scope, ...(options.limit !== undefined ? { limit: options.limit } : {}) }],
        amount,
        { ...(options.ttlSeconds !== undefined ? { ttlSeconds: options.ttlSeconds } : {}) },
      )
      // The single-scope shape carries no `scopes`; it is the same record.
      const { scopes: _scopes, used: _used, ...single } = reservation
      return single
    },
    async reserveMany(targets: readonly BudgetTarget[], amount: number, _options: ReserveManyOptions = {}): Promise<BudgetReservation> {
      // Check every target before incrementing any: a refusal increments
      // nothing, so a request that is blocked on one ancestor does not consume
      // headroom on another. A clamped target that fits its limit but not the
      // headroom left is granted the headroom; a request whose own amount
      // exceeds the limit, and a counter with no headroom, are still refused.
      const granted: number[] = []
      for (const target of targets) {
        const targetAmount = target.amount ?? amount
        const current = used.get(target.key) ?? 0
        if (target.limit !== undefined && current + targetAmount > target.limit) {
          const headroom = target.limit - current
          if (target.clamp === true && headroom > 0) {
            granted.push(headroom)
            continue
          }
          throw new GatewayError('budget_exceeded', `the budget scope "${target.key}" has insufficient headroom`, {
            scope: target.key,
            limit: target.limit,
            used: current,
            requested: targetAmount,
          })
        }
        granted.push(targetAmount)
      }
      const after: Record<string, number> = {}
      const reserved: ReservationTarget[] = []
      targets.forEach((target, index) => {
        const targetAmount = granted[index] ?? 0
        const next = (used.get(target.key) ?? 0) + targetAmount
        used.set(target.key, next)
        after[target.key] = next
        reserved.push({
          key: target.key,
          amount: targetAmount,
          ...(target.dimension !== undefined ? { dimension: target.dimension } : {}),
        })
      })
      sequence += 1
      const reservation: BudgetReservation = {
        id: `res_${sequence}`,
        scope: targets[0]?.key ?? '',
        scopes: targets.map(target => target.key),
        targets: reserved,
        amount,
        settled: false,
        tracked: targets.length > 0,
        used: after,
      }
      reservations.set(reservation.id, reservation)
      return reservation
    },
    async settle(reservation: BudgetReservation, actual: number): Promise<void> {
      const deltas: Record<string, number> = {}
      for (const target of reservation.targets ?? []) deltas[target.key] = actual - target.amount
      await this.settleByKey(reservation, deltas)
      reservation.amount = actual
    },
    async settleByKey(reservation: BudgetReservation, deltas: Readonly<Record<string, number>>): Promise<void> {
      if (reservation.tracked === true) {
        for (const [key, delta] of Object.entries(deltas)) {
          if (delta === 0) continue
          const current = used.get(key) ?? 0
          used.set(key, Math.max(0, current + delta))
        }
      }
      reservation.settled = true
      const actual = Object.values(deltas).reduce((total, delta) => total + delta, 0)
      reservation.amount = actual
      reservations.delete(reservation.id)
    },
    async release(reservation: BudgetReservation): Promise<void> {
      const deltas: Record<string, number> = {}
      for (const target of reservation.targets ?? []) deltas[target.key] = -target.amount
      await this.settleByKey(reservation, deltas)
    },
  }
}

/**
 * A state service that discards everything.
 *
 * The single-binary tier runs with no Redis and no ledger; a plugin that
 * needs durability must declare that dependency rather than silently losing
 * data.
 * @returns the state service.
 */
export function createNoopStateService(): StateService {
  return {
    increment(): void { /* discarded on purpose */ },
    get(): number {
      return 0
    },
    used(): number {
      return 0
    },
    async reserve(scope: string, amount: number, options: ReserveOptions = {}): Promise<BudgetReservation> {
      if (options.limit !== undefined && amount > options.limit) {
        throw new GatewayError('budget_exceeded', `the budget scope "${scope}" has insufficient headroom`, {
          scope,
          limit: options.limit,
          used: 0,
          requested: amount,
        })
      }
      return { id: 'noop', scope, amount, settled: false }
    },
    async reserveMany(targets: readonly BudgetTarget[], amount: number): Promise<BudgetReservation> {
      for (const target of targets) {
        const targetAmount = target.amount ?? amount
        if (target.limit !== undefined && targetAmount > target.limit) {
          throw new GatewayError('budget_exceeded', `the budget scope "${target.key}" has insufficient headroom`, {
            scope: target.key,
            limit: target.limit,
            used: 0,
            requested: targetAmount,
          })
        }
      }
      return {
        id: 'noop',
        scope: targets[0]?.key ?? '',
        amount,
        settled: false,
        targets: targets.map(target => ({
          key: target.key,
          amount: target.amount ?? amount,
          ...(target.dimension !== undefined ? { dimension: target.dimension } : {}),
        })),
      }
    },
    async settle(): Promise<void> { /* discarded on purpose */ },
    async settleByKey(): Promise<void> { /* discarded on purpose */ },
    async release(): Promise<void> { /* discarded on purpose */ },
  }
}
