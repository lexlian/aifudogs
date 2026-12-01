// SPDX-License-Identifier: Apache-2.0
/**
 * The `budget` phase: weekly/key/principal windows and RPM/TPM limits (D-BILL-6,
 * D-BILL-7).
 *
 * A request must pass **both** mechanisms D27 keeps independent: every org unit
 * on its ancestor path, and every budget tag it carries (0-N, D88). D-BILL-6
 * adds a key target and a principal target; D-BILL-7 adds RPM/TPM. All of them
 * are reserved in **one atomic call**, so a refusal charges nothing.
 *
 * | Concern | Where |
 * |---|---|
 * | Which spend limits apply, and their windows | this plugin, using `@aifudogs/gateway-budget` |
 * | Which rate limits apply | this plugin, same snapshot |
 * | The atomic multi-scope reservation | the injected `StateService` |
 * | Pre-flight pricing | the composition root supplies `estimate` |
 * | The actual charge | `pricing.rate-card` at `complete`; this plugin settles |
 *
 * **No eligible limit, no reservation.** An empty snapshot is not an empty
 * budget: the reloader refuses an empty source and the snapshot is signed, so
 * "no limits" means the tenant genuinely has none configured.
 *
 * The estimate is a **pre-flight** number: it is never billed. The
 * provider's usage block is the charge, and the reservation is reconciled to it
 * when `pricing.rate-card` has priced the request. An aborted stream still
 * reaches `complete` through the HTTP layer's `finally`, so its reservation is
 * released rather than leaked.
 */

import { convert, money } from '@aifudogs/gateway-accounting'
import type { FxRates, GatewayCurrency } from '@aifudogs/gateway-accounting'
import { GatewayError, scopePath, scopeSegments } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { budgetTagList } from '@aifudogs/gateway-identity'
import {
  budgetIndexFor,
  budgetKey,
  rateLabel,
  rateLimitKey,
  spendLabel,
  windowStart,
  windowTtlSeconds,
} from '@aifudogs/gateway-budget'
import type { BudgetException, BudgetLimit, BudgetSnapshot, BudgetTargetKind, BudgetWindow } from '@aifudogs/gateway-budget'
import { definePlugin } from '@aifudogs/gateway-plugin'
import type { BudgetReservation, BudgetTarget, GatewayPlugin, RequestScope, StateService } from '@aifudogs/gateway-plugin'
import {
  billingFacts,
  budgetReservation,
  setBudgetFacts,
  setBudgetReservation,
} from '@aifudogs/gateway-plugin'
import type { BudgetWarning } from '@aifudogs/gateway-plugin'

/** The pre-flight numbers a reservation needs. */
export interface BudgetEstimate {
  /** The estimated cost, in micros of {@link BudgetEstimate.currency}. */
  readonly micros: number
  /** The currency of the estimate; defaults to USD. */
  readonly currency?: GatewayCurrency
  /** The estimated input + output tokens, for TPM. */
  readonly tokens: number
  /** The FX snapshot used to produce this estimate, when one was required. */
  readonly fx?: FxRates
}

/** The options the budget plugin takes. */
export interface BudgetPluginOptions {
  /** The plugin name; defaults to `budget.limits`. */
  readonly name?: string
  /**
   * The current snapshot.
   *
   * A getter rather than a value: a reload swaps the reference under the
   * running plugin, and each request reads one immutable generation.
   */
  readonly snapshot: () => BudgetSnapshot | undefined
  /**
   * The pre-flight estimate. A number is accepted for callers that only price
   * spend; a TPM limit needs the token count, so the composition root supplies
   * `{ micros, tokens }`. An async estimator may read live pricing or resolve
   * the same candidate set as the route phase before admission.
   */
  readonly estimate: (scope: RequestScope, request: GatewayRequest) =>
    number | BudgetEstimate | undefined | Promise<number | BudgetEstimate | undefined>
  /**
   * The FX snapshot the gate converts an estimate into a limit's stamped
   * currency with. When absent, a same-currency estimate needs no rate;
   * a cross-currency one is refused rather than compared at an invented rate.
   * An estimate may carry the exact snapshot it used, avoiding a second live
   * read between pricing and admission.
   */
  readonly fx?: () => FxRates | undefined | Promise<FxRates | undefined>
  /** The state service that owns the counters. */
  readonly state: StateService
  /** The clock, injected for tests. */
  readonly now?: () => Date
  /**
   * Decide whether a warning is emitted for this `(target, window)`.
   *
   * The default is an in-process set; an HA deployment supplies a Redis
   * `SETNX`-backed gate so the second instance does not repeat the header.
   * @returns `true` the first time, `false` afterwards.
   */
  readonly warnGate?: (key: string) => Promise<boolean>
}

/** One target identity a request draws on. */
interface TargetIdentity {
  readonly kind: 'unit' | 'budget_tag' | 'key' | 'principal'
  readonly id: string
}

/**
 * One planned counter, with the identity a refusal must name.
 *
 * The counter key is an internal name; the kind, id and label are what the
 * caller needs. They are carried from the plan rather than re-derived from the
 * key, because with several tags a refusal that fell back to "the first target"
 * could name the wrong tag (D88).
 */
interface PlannedTarget {
  /** The state service's counter key. */
  readonly key: string
  /** The kind of target the counter belongs to. */
  readonly kind: BudgetTargetKind
  /** The unit, tag, key or principal id. */
  readonly id: string
  /**
   * The caller-facing label, from the shared renderer.
   *
   * A thunk: a label is read only on a refusal or a warning, so the renderer is
   * invoked on those paths alone rather than for every admitted request.
   */
  readonly label: () => string
  /** The budget window the counter belongs to; a minute rate has none. */
  readonly window?: BudgetWindow
}

/** One spend target a request may draw on, with the bounds resolved for now. */
interface ResolvedTarget extends PlannedTarget {
  readonly limit: BudgetLimit
  readonly window: BudgetWindow
  readonly windowStart: string
  /** The estimate converted into the limit's currency, once. */
  readonly amount: number
  /** The limit's stamped currency (USD on a historical limit). */
  readonly currency: GatewayCurrency
  /** The rate used for the conversion, when one was needed. */
  readonly rate?: number
  /** The as-of date of that rate. */
  readonly asOf?: string
  readonly warnMicros?: number
  readonly hardMicros?: number
}

/** One minute counter a request may draw on. */
interface RateTarget extends PlannedTarget {
  readonly limit: number
  readonly amount: number
  readonly dimension: 'rpm' | 'tpm'
}

/**
 * The materialized org path a request is attributed to.
 *
 * D81/D85: it is the credential's own snapshot of its lineage, and it is the
 * only source of a unit label — the retired flat level fields are not consulted.
 * @param scope - the request scope.
 * @returns the path.
 */
function principalPath(scope: RequestScope): string {
  const principal = scope.principal
  return principal.path !== undefined && principal.path.length > 0
    ? principal.path
    : scopePath({ orgId: principal.tenant })
}

/**
 * The ancestor unit ids of a principal.
 *
 * D81/D85: the ancestor set is read from the credential's **materialized
 * path** — the one record of a node's lineage. There is no fallback to a flat
 * list of levels: a credential that names a node but carries no path is
 * refused, because a truncated ancestor set would enforce only the root
 * budget and the refusal would say nothing about which scope failed.
 * @param scope - the request scope.
 * @param path - the principal's materialized path.
 * @returns the ancestor unit ids, root first.
 */
function unitAncestors(scope: RequestScope, path: string): string[] {
  const principal = scope.principal
  if (principal.path !== undefined && principal.path.length > 0) {
    const ids = scopeSegments(path).map(segment => segment.id)
    if (ids.length > 0) return ids
  }
  if (principal.orgUnitId !== undefined && principal.orgUnitId !== principal.tenant) {
    throw new GatewayError(
      'unavailable',
      'the credential names an org unit but carries no materialized path',
    )
  }
  return [principal.tenant]
}

/**
 * The budget tags a credential is gated by, in one reading and in its order.
 *
 * v2 stores 0-N tags; a legacy record carries only the singular alias, which
 * reads as a one-element list (D88). A record that repeats a tag keeps
 * the first occurrence only: the same counter reserved twice would charge one
 * request twice.
 * @param scope - the request scope.
 * @returns the tag ids, in the principal's order, without duplicates.
 */
function budgetTagsOf(scope: RequestScope): readonly string[] {
  const principal = scope.principal
  const tags = budgetTagList({
    ...(principal.budgetTags !== undefined ? { budgetTags: principal.budgetTags } : {}),
    ...(principal.budgetTagId !== undefined ? { budgetTagId: principal.budgetTagId } : {}),
  })
  return [...new Set(tags)]
}

/** The target identities a request draws on. */
function identitiesOf(scope: RequestScope, path: string): TargetIdentity[] {
  const identities: TargetIdentity[] = unitAncestors(scope, path).map(id => ({ kind: 'unit', id }))
  // Every tag is an independent AND gate, so each is its own identity and each
  // yields its own limit in the one reservation below.
  for (const id of budgetTagsOf(scope)) identities.push({ kind: 'budget_tag', id })
  const principal = scope.principal
  if (principal.keyId !== undefined) {
    identities.push({ kind: 'key', id: principal.keyId })
  }
  if (principal.principalId !== undefined) {
    identities.push({ kind: 'principal', id: principal.principalId })
  }
  return identities
}

/** The snapshot-scoped key an exception is indexed under. */
function exceptionKey(orgId: string, kind: BudgetTargetKind, id: string, window: BudgetWindow): string {
  return `${orgId}\u0000${kind}\u0000${id}\u0000${window}`
}

/**
 * The exceptions of one snapshot, grouped by the target they can extend.
 *
 * A snapshot is immutable per generation, so its exceptions are scanned once
 * when the generation is first seen and reused by every request on it — the
 * same build-once rule `budgetIndexFor` applies to the limits. The expiry check
 * stays per request: it depends on `now()`, not on the snapshot.
 */
type ExceptionIndex = Map<string, readonly BudgetException[]>

const EXCEPTION_INDEXES = new WeakMap<BudgetSnapshot, ExceptionIndex>()

function exceptionIndexFor(snapshot: BudgetSnapshot): ExceptionIndex {
  const existing = EXCEPTION_INDEXES.get(snapshot)
  if (existing !== undefined) return existing
  const byTarget = new Map<string, BudgetException[]>()
  for (const exception of snapshot.exceptions) {
    const key = exceptionKey(exception.orgId, exception.targetKind, exception.targetId, exception.window)
    const entries = byTarget.get(key)
    if (entries === undefined) byTarget.set(key, [exception])
    else entries.push(exception)
  }
  EXCEPTION_INDEXES.set(snapshot, byTarget)
  return byTarget
}

/** The extra headroom the active exceptions on a limit grant. */
function exceptionMicros(index: ExceptionIndex, limit: BudgetLimit, at: Date): number {
  const entries = index.get(exceptionKey(limit.orgId, limit.targetKind, limit.targetId, limit.window))
  if (entries === undefined) return 0
  let extra = 0
  for (const exception of entries) {
    if (Date.parse(exception.expiresAt) <= at.getTime()) continue
    extra += exception.extraMicros
  }
  return extra
}

/** Normalize the estimate shape. */
function estimateOf(value: number | BudgetEstimate | undefined): BudgetEstimate | undefined {
  if (value === undefined) return undefined
  return typeof value === 'number' ? { micros: value, tokens: 0 } : value
}

/**
 * Evaluate and reserve budgets and rate limits for one request.
 * @param options - the snapshot getter, the estimator, and the state service.
 * @returns the plugin.
 */
export function budgetPlugin(options: BudgetPluginOptions): GatewayPlugin {
  const now = options.now ?? (() => new Date())
  const warned = new Set<string>()
  const gate = options.warnGate ?? (async (key: string) => {
    if (warned.has(key)) return false
    warned.add(key)
    return true
  })

  return definePlugin({
    name: options.name ?? 'budget.limits',
    phases: ['budget', 'complete'],
    // A hard limit must refuse the request; a settlement failure must not fail
    // a response that was already produced (it is recorded as a degradation).
    onError: { budget: 'fail-closed', complete: 'fail-open' },
    apply(_ctx, hooks) {
      hooks.on('budget', async (scope, request) => {
        const snapshot = options.snapshot()
        if (snapshot === undefined) return
        const orgId = scope.tenant
        // The path is read once per request: the ancestor set and every unit
        // label are derived from it.
        const path = principalPath(scope)
        const identities = identitiesOf(scope, path)
        // The snapshot is immutable per generation, so the lookup view is built
        // once for it rather than scanned on every request.
        const index = budgetIndexFor(snapshot)

        const at = now()
        const timezone = snapshot.timezones[orgId] ?? 'UTC'
        const spend = index.spendLimits(orgId, identities)
        const rates = index.rateLimits(orgId, identities)
        if (spend.length === 0 && rates.length === 0) return

        const estimate = estimateOf(await options.estimate(scope, request))
        const needsTokens = rates.some(limit => limit.tpm !== undefined)
        if (estimate === undefined && (spend.some(limit => limit.hardMicros !== undefined) || needsTokens)) {
          throw new GatewayError(
            'unavailable',
            `no price is configured for model "${request.model}", so its budget cannot be enforced`,
            { model: request.model, reason: 'unpriced' },
          )
        }
        const micros = estimate === undefined ? 0 : Math.max(0, Math.floor(estimate.micros))
        const tokens = estimate === undefined ? 0 : Math.max(0, Math.floor(estimate.tokens))
        const estimateCurrency: GatewayCurrency = estimate?.currency ?? 'USD'
        const fx = estimate?.fx ?? await options.fx?.()

        const resolved: ResolvedTarget[] = spend.map((limit) => {
          const extra = exceptionMicros(exceptionIndexFor(snapshot), limit, at)
          const start = windowStart(limit.window, at, limit.anchorAt, timezone)
          // A limit's thresholds are stamped in the currency that was global
          // when it was written. Convert the estimate into that currency
          // once, here, so the comparison and the refusal both name one rate.
          const currency: GatewayCurrency = limit.currency ?? 'USD'
          let amount = micros
          let rate: number | undefined
          if (micros > 0 && currency !== estimateCurrency) {
            rate = fx?.rates[currency] ?? fx?.rates[estimateCurrency]
            if (rate === undefined) {
              throw new GatewayError(
                'unavailable',
                `no FX rate is available to compare a ${estimateCurrency} estimate with a ${currency} budget`,
                { reason: 'fx-unavailable', from: estimateCurrency, to: currency },
              )
            }
            amount = convert(money(micros, estimateCurrency), currency, rate).micros
          }
          return {
            key: budgetKey(limit.orgId, limit.window, limit.targetKind, limit.targetId, start),
            kind: limit.targetKind,
            id: limit.targetId,
            label: () => spendLabel(limit, path),
            window: limit.window,
            limit,
            windowStart: start,
            amount,
            currency,
            ...(rate !== undefined ? { rate, ...(fx?.asOf !== undefined ? { asOf: fx.asOf } : {}) } : {}),
            ...(limit.warnMicros !== undefined ? { warnMicros: limit.warnMicros + extra } : {}),
            ...(limit.hardMicros !== undefined ? { hardMicros: limit.hardMicros + extra } : {}),
          }
        })

        // Each target names what it measures, so settlement does not have to
        // re-derive it from the key. Spend is clamped: the reservation is
        // the request's worst case, but a limit a single request can never fill
        // must still be spendable, so the headroom left is granted when the
        // worst case fits the limit itself. A rate target is not clamped — a
        // request over a minute allowance is a 429, not a partial admission.
        const budgetTargets: BudgetTarget[] = resolved.map(target => ({
          key: target.key,
          dimension: 'spend',
          clamp: true,
          ...(target.hardMicros !== undefined ? { limit: target.hardMicros } : {}),
          amount: target.amount,
          ttlSeconds: windowTtlSeconds(target.limit.window),
        }))
        const rateTargets: RateTarget[] = []
        for (const limit of rates) {
          if (limit.rpm !== undefined) {
            rateTargets.push({
              key: rateLimitKey(orgId, 'rpm', limit.targetKind, limit.targetId, at),
              kind: limit.targetKind,
              id: limit.targetId,
              limit: limit.rpm,
              amount: 1,
              label: () => rateLabel(limit),
              dimension: 'rpm',
            })
          }
          if (limit.tpm !== undefined) {
            rateTargets.push({
              key: rateLimitKey(orgId, 'tpm', limit.targetKind, limit.targetId, at),
              kind: limit.targetKind,
              id: limit.targetId,
              limit: limit.tpm,
              amount: tokens,
              label: () => rateLabel(limit),
              dimension: 'tpm',
            })
          }
        }
        const targets: BudgetTarget[] = [
          ...budgetTargets,
          ...rateTargets.map(target => ({
            key: target.key,
            limit: target.limit,
            amount: target.amount,
            dimension: target.dimension,
            // A minute counter needs to outlive its minute, not the budget window.
            ttlSeconds: 120,
          })),
        ]
        const ttlSeconds = Math.max(120, ...targets.map(target => target.ttlSeconds ?? 0))

        // The state service reports the failing counter by its key; these maps
        // turn that key back into the target a caller can name.
        const spendByKey = new Map(resolved.map(target => [target.key, target]))
        const rateByKey = new Map(rateTargets.map(target => [target.key, target]))

        let reservation: BudgetReservation
        try {
          reservation = await options.state.reserveMany(targets, micros, { ttlSeconds })
        } catch (error) {
          if (!(error instanceof GatewayError)) {
            throw new GatewayError(
              'unavailable',
              'the budget state could not be reached, so the request cannot be admitted safely',
              {
                dependency: 'budget-state',
                cause: error instanceof Error ? error.message : String(error),
              },
            )
          }
          if (error.code !== 'budget_exceeded') throw error
          const blockedKey = typeof error.details.scope === 'string' ? error.details.scope : undefined
          const blockedRate = blockedKey === undefined ? undefined : rateByKey.get(blockedKey)
          const blockedSpend = blockedKey === undefined ? undefined : spendByKey.get(blockedKey)
          if (blockedRate !== undefined) {
            const label = blockedRate.label()
            // The limiter's counter is a UTC-minute bucket, so the earliest a
            // retry can succeed is the next minute boundary. Publish that as
            // the delta the 429's `Retry-After` renders; the transport ceils it
            // to whole seconds, and the value is always at least 1 ms.
            const retryAfterMs = Math.max(1, 60_000 - (at.getTime() % 60_000))
            throw new GatewayError('rate_limited', `the rate limit "${label}" has no headroom for this minute`, {
              scope: label,
              targetKind: blockedRate.kind,
              targetId: blockedRate.id,
              window: 'minute',
              limit: blockedRate.limit,
              used: error.details.used,
              requested: blockedRate.amount,
              retryAfterMs,
            })
          }
          // Only a genuinely unknown counter falls back to the first target: a
          // service that reports a key must name the target that owns it, so with
          // several tags the refusal cannot silently name the wrong one.
          const blocked = blockedSpend ?? resolved[0]
          if (blocked === undefined) throw error
          // The refusal names the target, never a raw counter key: the caller
          // needs to know which budget to raise, and a key is an internal name.
          const label = blocked.label()
          throw new GatewayError(
            'budget_exceeded',
            blocked.kind === 'budget_tag'
              ? `the budget tag "${blocked.id}" has no headroom for ${blocked.window}`
              : `the budget for "${label}" has no headroom for ${blocked.window}`,
            {
              targetKind: blocked.kind,
              targetId: blocked.id,
              window: blocked.window,
              windowStart: blocked.windowStart,
              scope: label,
              limit: blocked.hardMicros,
              used: error.details.used,
              requested: blocked.amount,
              // A refusal stays explainable after a rate move: it names the
              // currency and the rate the estimate was converted at.
              ...(blocked.rate !== undefined
                ? { currency: blocked.currency, rate: blocked.rate, fxAsOf: blocked.asOf }
                : {}),
            },
          )
        }

        setBudgetReservation(scope, reservation)

        // What each counter actually holds, which may be less than the request's
        // worst case when a spend limit was clamped.
        const held = new Map((reservation.targets ?? []).map(target => [target.key, target.amount]))
        const warnings: BudgetWarning[] = []
        for (const target of resolved) {
          if (target.warnMicros === undefined) continue
          const used = reservation.used?.[target.key] ?? 0
          if (used < target.warnMicros) continue
          const suppressionKey = `${target.limit.orgId}|${target.kind}|${target.id}|${target.window}|${target.windowStart}`
          if (!await gate(suppressionKey)) continue
          // `remaining` is measured against **settled** spend. The
          // reservation only holds this request's bound (or the headroom left),
          // so subtracting it would warn a client that a limit it has not
          // consumed is nearly gone. The threshold above still counts the
          // reservation, so the request that is about to cross is the one told.
          const settled = Math.max(0, used - (held.get(target.key) ?? target.amount))
          const remainingMicros = Math.max(0, (target.hardMicros ?? target.warnMicros) - settled)
          const label = target.label()
          warnings.push({
            orgId: target.limit.orgId,
            targetKind: target.kind,
            targetId: target.id,
            window: target.window,
            windowStart: target.windowStart,
            scope: label,
            remainingMicros,
            header: `scope=${label}; remaining=${remainingMicros}; window=${target.windowStart}`,
          })
        }
        // The request-time snapshot the ledger records: an entry per tag,
        // in the principal's order, even when the snapshot does not know its
        // name — ids and names must stay index-aligned.
        const tags = budgetTagsOf(scope).map((id) => {
          const name = index.tagName(orgId, id)
          return name === undefined ? { id } : { id, name }
        })
        // The singular name is a deprecated first-tag alias; the first tag that
        // *has* a name is the closest thing a one-tag reader can be given.
        const firstNamed = tags.find(tag => tag.name !== undefined)?.name
        // The ledger records what was held, not the request's worst case: a
        // clamped counter holds only the headroom it was granted. With several
        // spend counters the largest hold is reported, which is the estimate
        // itself whenever no counter was clamped.
        const reservedSpend = (reservation.targets ?? [])
          .filter(target => target.dimension === 'spend')
          .map(target => target.amount)
        setBudgetFacts(scope, {
          reservedMicros: reservedSpend.length === 0 ? micros : Math.max(...reservedSpend),
          warnings,
          ...(tags.length > 0 ? { budgetTags: tags } : {}),
          ...(firstNamed !== undefined ? { budgetTagName: firstNamed } : {}),
        })
      })

      // Reconcile the reservation against the provider-priced cost and actual
      // tokens. Pricing runs at `complete` with priority 0; this handler runs
      // after it.
      hooks.on('complete', async (scope, request) => {
        const reservation = budgetReservation<BudgetReservation>(scope)
        if (reservation === undefined) return
        const billing = billingFacts(scope)
        const actualMicros = billing?.costMicros ?? 0
        const actualTokens = request.usage === undefined
          ? 0
          : request.usage.inputTokens + request.usage.outputTokens
        // Each counter settles by the dimension its plan declared. Spend takes
        // the cost delta, TPM the token delta, and RPM keeps the admitted
        // request (delta 0) — never a guess parsed from the key's text.
        const deltas: Record<string, number> = {}
        for (const target of reservation.targets ?? []) {
          if (target.dimension === 'rpm') deltas[target.key] = 0
          else if (target.dimension === 'tpm') deltas[target.key] = actualTokens - target.amount
          else deltas[target.key] = actualMicros - target.amount
        }
        await options.state.settleByKey(reservation, deltas)
      }, { priority: 10 })
    },
  })
}
