// SPDX-License-Identifier: Apache-2.0
/**
 * Typed request facts.
 *
 * A phase's contribution reaches the phases after it through the request
 * scope's scratch map. That map is stringly typed by nature, so the keys and
 * the shapes they hold live here, in the plugin contract, rather than in any
 * one producer: the `cacheLookup` plugin writes a fact the HTTP layer reads,
 * the `authorize` plugin records the key's pair order the `route` phase reads,
 * and neither package has to depend on the other.
 */

import type {
  GatewayRequest,
  Principal,
  RouteDecision,
  StreamChunk,
  TokenUsage,
  UsageCompressionFacts,
  UsagePrice,
} from '@aifudogs/gateway-core'
import type { PhaseSpanOutcome } from './runtime.ts'
import type { RequestScope } from './scope.ts'

/** The scope-data key the `compress` phase writes (D-C05-8). */
export const COMPRESSION_FACTS_KEY = 'gateway.compression'

/** The scope-data key the `cacheLookup` phase writes. */
export const CACHE_FACTS_KEY = 'gateway.cache.facts'

/** The scope-data key the `cache.response` plugin writes. */
export const CACHE_DECISION_KEY = 'gateway.cache.decision'

/** The scope-data key the tool-call inspector writes. */
export const TOOL_CALL_FACTS_KEY = 'gateway.toolCalls'

/** The scope-data key the content guardrail writes. */
export const GUARDRAIL_FACTS_KEY = 'gateway.guardrail'

/** The scope-data key the `complete` phase's pricing step writes. */
export const BILLING_FACTS_KEY = 'gateway.billing'

/** The scope-data key the HTTP layer writes the response digest under. */
export const AUDIT_RESPONSE_KEY = 'gateway.audit.response'

/**
 * The scope-data key the `audit` phase writes the chained record hash under.
 *
 * The HTTP layer reads this when it builds the GenAI span, so the span
 * names the exact chained record it joins to instead of relying on a shared
 * trace id. The value is the real `AuditRecord.hash`, not a recomputed digest.
 */
export const AUDIT_RECORD_HASH_KEY = 'gateway.audit.recordHash'

/**
 * The scope-data key the HTTP layer writes the inbound trace id under.
 *
 * The value deliberately stays the bare `'traceId'` rather than following the
 * `gateway.*` namespace of the other keys: it is the wire-level trace id from
 * the `traceparent` header, and renaming it would stop the audit producer and
 * the span builder from finding it — a silent loss of the trace/record link
 * One home here; no other module may spell the key literally.
 */
export const TRACE_ID_KEY = 'traceId'

/**
 * Record the trace id the request ran under.
 *
 * Written by admission before the handler runs. A request with no inbound
 * trace leaves the key unset; no request id is substituted (D2).
 * @param scope - the request scope.
 * @param traceId - the inbound trace id.
 */
export function setTraceId(scope: RequestScope, traceId: string): void {
  scope.setData(TRACE_ID_KEY, traceId)
}

/**
 * Read the trace id the request ran under.
 * @param scope - the request scope.
 * @returns the trace id, or `undefined` when none was recorded. A malformed or
 * empty value is treated as absent, so no invented id reaches the audit record
 * or the span.
 */
export function traceId(scope: RequestScope): string | undefined {
  const value = scope.getData(TRACE_ID_KEY)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** The scope-data key the HTTP layer writes the settled outcome under. */
export const REQUEST_OUTCOME_KEY = 'gateway.request.outcome'

/** The scope-data key the HTTP layer writes the opening-phase path under. */
export const PHASE_OUTCOMES_KEY = 'gateway.phase.outcomes'

/** How a request ended, as the audit record needs to state it. */
export type RequestOutcome = 'completed' | 'aborted' | 'guardrail' | 'error'

/**
 * Record how the request ended.
 *
 * Written by the HTTP layer before the closing phases run, so the audit
 * producer states the outcome instead of inferring it from whether a usage
 * block arrived (D-C06-6).
 * @param scope - the request scope.
 * @param outcome - the settled outcome.
 */
export function setRequestOutcome(scope: RequestScope, outcome: RequestOutcome): void {
  scope.setData(REQUEST_OUTCOME_KEY, outcome)
}

/**
 * Read how the request ended.
 * @param scope - the request scope.
 * @returns the outcome, or `undefined` outside the HTTP path.
 */
export function requestOutcome(scope: RequestScope): RequestOutcome | undefined {
  return scope.getData(REQUEST_OUTCOME_KEY) as RequestOutcome | undefined
}

/**
 * The decision path of one request's opening phases.
 *
 * Written by the HTTP layer before the closing phases run, so the audit
 * producer can state which gates a request passed and where it stopped —
 * without carrying latency numbers, which would bloat a record that must stay
 * small.
 */
export interface PhaseOutcomesFacts {
  /** The phases that ran before the closing phases, in execution order. */
  readonly phases: readonly { readonly phase: string; readonly outcome: PhaseSpanOutcome }[]
}

/**
 * Record the opening-phase decision path.
 * @param scope - the request scope.
 * @param facts - the phases that ran before the closing phases.
 */
export function setPhaseOutcomes(scope: RequestScope, facts: PhaseOutcomesFacts): void {
  scope.setData(PHASE_OUTCOMES_KEY, facts)
}

/**
 * Read the opening-phase decision path.
 * @param scope - the request scope.
 * @returns the phases, or `undefined` when the HTTP layer did not record them.
 */
export function phaseOutcomes(scope: RequestScope): PhaseOutcomesFacts | undefined {
  return scope.getData(PHASE_OUTCOMES_KEY) as PhaseOutcomesFacts | undefined
}

/** The scope-data key the HTTP layer writes the collected response under. */
export const RESPONSE_CHUNKS_KEY = 'gateway.cache.response'

/** The scope-data key the `budget` phase writes its warnings under. */
export const BUDGET_FACTS_KEY = 'gateway.budget'

/** The scope-data key the `budget` phase records its reservation under. */
export const BUDGET_RESERVATION_KEY = 'gateway.budget.reservation'

/** What the `cacheLookup` phase learned about the request's prefix. */
export interface CacheFacts {
  /** The SHA-256 of the stable prefix, bound to the tenant namespace (D-C3). */
  readonly prefixHash: string
  /** The tenant namespace the prefix identity is bound to. */
  readonly namespace: string
  /**
   * The hash of the tool schema alone, which the prefix hash now covers.
   *
   * Write-only in the shipped path: `cacheLookup` records it, no consumer
   * reads it. Retained deliberately — a future plan-header or diagnostics
   * field may want to explain a prefix identity by its tool schema, and the
   * value is already computed once by `planPrefix`.
   */
  readonly toolSchemaHash: string
  /** How many characters of the conversation are stable. */
  readonly stableChars: number
  /** The stable prefix's estimated tokens. */
  readonly stableTokens: number
  /** Whether the prefix is long enough for a provider cache to help. */
  readonly eligible: boolean
  /** Why it is not eligible, when it is not. */
  readonly reason?: string
  /**
   * The wire family the plan is for.
   *
   * Write-only in the shipped path: `cacheLookup` records it and
   * `formatCachePlanHeader` does not read it. Retained deliberately because a
   * future header may report the wire family alongside the plan, and both
   * producers already agree on the value.
   */
  readonly style: 'anthropic' | 'openai' | 'none'
  /** How many provider cache markers the plan asks for (D-C1). */
  readonly breakpoints: number
}

/**
 * What the `compress` phase did.
 *
 * Alias of the canonical ledger fact {@link UsageCompressionFacts} in
 * `@aifudogs/gateway-core`: one editable declaration of the shape serves
 * the compressor, the plugin contract and the ledger row. Re-exporting it under
 * the plugin's public name keeps the SDK surface stable for consumers, and
 * adds no package edge — `plugin` already depends on `core`. `degraded`
 * remains a contract: a fail-open compressor must not be indistinguishable
 * from one that chose not to compress.
 */
export type CompressionFacts = UsageCompressionFacts

/**
 * Record what the `compress` phase did.
 * @param scope - the request scope.
 * @param facts - the compression result.
 */
export function setCompressionFacts(scope: RequestScope, facts: CompressionFacts): void {
  scope.setData(COMPRESSION_FACTS_KEY, facts)
}

/**
 * Read what the `compress` phase did.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no compressor ran.
 */
export function compressionFacts(scope: RequestScope): CompressionFacts | undefined {
  return scope.getData(COMPRESSION_FACTS_KEY) as CompressionFacts | undefined
}

/** What the tool-call inspector has observed on one request. */
export interface ToolCallFacts {
  /** How many tool calls completed with parsable arguments. */
  readonly completed: number
  /** The names of the calls that completed, in arrival order. */
  readonly names: readonly string[]
}

/**
 * Record the cache prefix facts.
 * @param scope - the request scope.
 * @param facts - what the lookup learned.
 */
export function setCacheFacts(scope: RequestScope, facts: CacheFacts): void {
  scope.setData(CACHE_FACTS_KEY, facts)
}

/**
 * Read the cache prefix facts.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no lookup ran.
 */
export function cacheFacts(scope: RequestScope): CacheFacts | undefined {
  return scope.getData(CACHE_FACTS_KEY) as CacheFacts | undefined
}

/**
 * The plan the wire adapters consume (D-C1).
 *
 * Structurally identical to `@aifudogs/gateway-cache`'s `PrefixPlan`, declared
 * here because the plugin contract owns the fact shapes and neither package may
 * import the other. `plugins/src/cache-lookup.ts` proves the two shapes
 * agree at build time by assigning one to the other.
 */
export interface CachePlanFacts {
  /** The tenant namespace the plan is bound to. */
  readonly namespace: string
  /** The namespace-scoped hash of the stable prefix. */
  readonly prefixHash: string
  /** The hash of the tool schema alone. */
  readonly toolSchemaHash: string
  /** The canonical stable text. */
  readonly stableText: string
  /** The stable text's character count. */
  readonly stableChars: number
  /** The stable prefix's estimated tokens. */
  readonly stableTokens: number
  /** The provider's minimum cacheable prefix. */
  readonly minimum: number
  /** The provider's cacheable-region granularity. */
  readonly increment: number
  /** Whether the provider can cache this prefix at all. */
  readonly eligible: boolean
  /** Why it cannot, when it cannot. */
  readonly reason?: string
  /** The wire family. */
  readonly style: 'anthropic' | 'openai' | 'none'
  /** The positions an adapter may mark. */
  readonly targets: {
    readonly system: boolean
    readonly toolIndex?: number
    readonly lastStableMessageIndex?: number
  }
  /** How many markers the plan asks for. */
  readonly breakpointCount: number
}

/** The request-metadata key the plan is written under. */
export const CACHE_PLAN_METADATA_KEY = 'gateway.cache.plan'

/**
 * Record the request's cache plan.
 *
 * It travels on the request rather than the scope because the wire adapters
 * that consume it — the provider body transform and the Anthropic passthrough
 * — are handed a request, not a scope.
 * @param request - the canonical request.
 * @param plan - the plan.
 */
export function setCachePlan(request: GatewayRequest, plan: CachePlanFacts): void {
  request.metadata.set(CACHE_PLAN_METADATA_KEY, plan)
}

/**
 * Read the request's cache plan.
 * @param request - the canonical request.
 * @returns the plan, or `undefined` when L0 did not run.
 */
export function cachePlanOf(request: GatewayRequest): CachePlanFacts | undefined {
  return request.metadata.get(CACHE_PLAN_METADATA_KEY) as CachePlanFacts | undefined
}

/** The scope-data key for the same plan, for adapters handed a scope. */
export const CACHE_PLAN_FACTS_KEY = 'gateway.cache.plan.facts'

/**
 * Hand the one computed plan to adapters that receive a scope rather than a
 * request (the Anthropic passthrough). This is the same object, not a second
 * computation; the request metadata remains the plan's canonical home.
 * @param scope - the request scope.
 * @param plan - the plan already recorded on the request.
 */
export function setCachePlanFacts(scope: RequestScope, plan: CachePlanFacts): void {
  scope.setData(CACHE_PLAN_FACTS_KEY, plan)
}

/**
 * Read the plan handed to a scope adapter.
 * @param scope - the request scope.
 * @returns the plan, or `undefined` when `cacheLookup` did not run.
 */
export function cachePlanFromScope(scope: RequestScope): CachePlanFacts | undefined {
  return scope.getData(CACHE_PLAN_FACTS_KEY) as CachePlanFacts | undefined
}

/**
 * The one rendering of the L0 plan header. Both chat and Messages use it,
 * so a field added to `CacheFacts` cannot be formatted differently on one route.
 * @param facts - what `cacheLookup` recorded, if it ran.
 * @returns the header value.
 */
export function formatCachePlanHeader(facts: CacheFacts | undefined): string {
  if (facts === undefined) return 'none'
  return `prefix=${facts.prefixHash.slice(0, 12)};stable=${facts.stableTokens};bp=${facts.breakpoints};eligible=${facts.eligible}`
}

/** A stored response, in the shape the HTTP handler replays. */export interface CachedResponse {
  /** The canonical response; both renderers consume it. */
  readonly chunks: readonly StreamChunk[]
  /** The model the caller asked for. */
  readonly model: string
  /** The provider that served it. */
  readonly provider: string
  /** The model that actually served it. */
  readonly servedModel: string
  /** The deployment target, when the registry named one. */
  readonly targetId?: string
  /** The provider's usage at store time, for the avoidable-token count. */
  readonly usage?: TokenUsage
  /** When it was stored, epoch milliseconds. */
  readonly storedAt: number
  /** When it expires, epoch milliseconds. */
  readonly expiresAt: number
}

/**
 * What the `cache.response` plugin decided for this request (D-C5, D-C7).
 *
 * `miss` is not an absence: it carries the key the handler will single-flight
 * on and store under. A handler that sees no decision at all is serving with
 * L1 disabled, which is a different state from a miss.
 */
export interface CacheDecisionFacts {
  /** The store key, present on a hit and on a miss. */
  readonly key: string
  /** Whether the response came from the store, must come from the provider, or bypassed. */
  readonly mode: 'hit' | 'miss' | 'bypass'
  /** The tenant namespace the key is bound to. */
  readonly namespace: string
  /** The stored response, on a hit. */
  readonly entry?: CachedResponse
  /**
   * Why the request bypassed the cache, when it did.
   *
   * Write-only in the shipped path: `cache.response` records it on the
   * bypass decision and the HTTP handler only reads `mode`. Retained
   * deliberately — a future `X-Gateway-Cache` header may carry the bypass
   * reason, and the caller already has the string at decision time.
   */
  readonly reason?: string
}

/**
 * Record the L1 decision.
 * @param scope - the request scope.
 * @param facts - the decision.
 */
export function setCacheDecision(scope: RequestScope, facts: CacheDecisionFacts): void {
  scope.setData(CACHE_DECISION_KEY, facts)
}

/** What the HTTP layer collected for a possible L1 write (D-C6). */
export interface ResponseChunksFacts {
  /** The canonical chunks, excluding the provider's `usage` frame. */
  readonly chunks: readonly StreamChunk[]
  /** Whether the client asked for a stream. */
  readonly streamed: boolean
  /** The approximate serialized size. */
  readonly bytes: number
  /** True when the collector stopped at `maxEntryBytes`; the entry is not stored. */
  readonly overflow: boolean
}

/**
 * Record the collected response for the `complete` phase to store.
 * @param scope - the request scope.
 * @param facts - the collected chunks.
 */
export function setResponseChunks(scope: RequestScope, facts: ResponseChunksFacts): void {
  scope.setData(RESPONSE_CHUNKS_KEY, facts)
}

/**
 * Read the collected response.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no collection ran.
 */
export function responseChunks(scope: RequestScope): ResponseChunksFacts | undefined {
  return scope.getData(RESPONSE_CHUNKS_KEY) as ResponseChunksFacts | undefined
}

/**
 * Read the L1 decision.
 * @param scope - the request scope.
 * @returns the decision, or `undefined` when L1 is disabled for this request.
 */
export function cacheDecision(scope: RequestScope): CacheDecisionFacts | undefined {
  return scope.getData(CACHE_DECISION_KEY) as CacheDecisionFacts | undefined
}

/** The price the `complete` phase attached to the request. */
export interface BillingFacts {
  /** The final contract cost in integer micro-USD (`contract.micros`). */
  readonly costMicros: number
  /** The undiscounted list cost, when the card computed one (D-BILL-4). */
  readonly listMicros?: number
  /** The cost after batch/contract multipliers, before the tenant override. */
  readonly effectiveMicros?: number
  /** The rate-card version the cost was computed under. */
  readonly rateCardVersion: string
  /** The SKU the card priced. */
  readonly skuId: string
  /** The currency of the amounts, from the billing list. */
  readonly currency: 'USD' | 'CNY'
  /** Which price authority supplied the card (D-BILL-1); a billing list id. */
  readonly priceSource?: string
  /** The service tier the card priced (D-BILL-4). */
  readonly serviceTier?: 'sync' | 'batch'
  /** The long-context tier's lower bound, when a tier priced the request (D33). */
  readonly tierFromInputTokens?: number
  /**
   * What the provider cache saved against the same tokens billed as ordinary
   * input, in micro-USD.
   *
   * Derived from the card's cache-read/write rates, so a card that prices the
   * cache the same as input honestly reports zero. Never negative.
   */
  readonly cacheSavingsMicros?: number
  /**
   * Why the request has no cost. Present only on an unpriced fact: the served
   * model had no rate card, and a fallback to the requested model's card would
   * charge a rate for a model the gateway did not call.
   */
  readonly unpricedReason?: string
}

/**
 * The billing fact for a request no card prices (D71, D73).
 *
 * It deliberately carries **no** `costMicros` and no `rateCardVersion`: zero
 * would be a fabricated price, and the console renders a missing cost as
 * "unpriced". The reason travels with the fact so the ledger row is honest
 * instead of silently costless.
 */
export interface UnpricedBillingFacts {
  /** Never set: an unpriced request has no cost. */
  readonly costMicros?: undefined
  /** Never set: an unpriced request has no list cost. */
  readonly listMicros?: undefined
  /** Never set: an unpriced request has no effective cost. */
  readonly effectiveMicros?: undefined
  /** Never set: no card was applied. */
  readonly rateCardVersion?: undefined
  /** Never set: no authority priced the request. */
  readonly priceSource?: undefined
  /** Never set: no card priced a service tier. */
  readonly serviceTier?: undefined
  /** Never set: no card priced a long-context tier. */
  readonly tierFromInputTokens?: undefined
  /** Never set: no card, so no cache saving was computed. */
  readonly cacheSavingsMicros?: undefined
  /** The SKU that had no card. */
  readonly skuId: string
  /** The currency; `USD` for an unpriced row, never assumed elsewhere. */
  readonly currency: 'USD' | 'CNY'
  /** Why the request has no cost. */
  readonly unpricedReason: string
}

/** Either a priced fact or the honest record of an unpriceable one. */
export type BillingFact = BillingFacts | UnpricedBillingFacts

/**
 * Record the price of the request.
 * @param scope - the request scope.
 * @param facts - the priced cost.
 */
export function setBillingFacts(scope: RequestScope, facts: BillingFact): void {
  scope.setData(BILLING_FACTS_KEY, facts)
}

/**
 * Read the price of the request.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when the request was not priced.
 */
export function billingFacts(scope: RequestScope): BillingFact | undefined {
  return scope.getData(BILLING_FACTS_KEY) as BillingFact | undefined
}

/**
 * Project one billing fact onto the price fields durable consumers share.
 *
 * This is the one implementation of the projection whose HTTP-facing name is
 * `billingOf` (`@aifudogs/gateway-http`). Keeping the implementation in the
 * plugin contract lets the audit producer — which cannot depend on `http` —
 * consume the same named fields instead of re-reading `costMicros` and
 * `rateCardVersion` by hand. FOCUS stays a separate, documented re-aggregation
 *  and does not use this projection.
 *
 * The branches are exhaustive over {@link BillingFact}: a priced fact carries
 * the cost triple and the cache counterfactual; an unpriced one carries the
 * reason and **no** amount, because zero would be a fabricated price.
 * @param fact - the fact the `complete` phase attached, if any.
 * @returns the price fields; empty when nothing priced the request.
 */
export function billingPriceOf(fact: BillingFact | undefined): UsagePrice {
  if (fact === undefined) return {}
  if (fact.costMicros === undefined) {
    // Unpriced: no amount at all, and the reason the row has none.
    return {
      skuId: fact.skuId,
      unpricedReason: fact.unpricedReason,
    }
  }
  return {
    skuId: fact.skuId,
    currency: fact.currency,
    rateCardVersion: fact.rateCardVersion,
    costMicros: fact.costMicros,
    contractCostMicros: fact.costMicros,
    ...(fact.listMicros !== undefined ? { listCostMicros: fact.listMicros } : {}),
    ...(fact.effectiveMicros !== undefined ? { effectiveCostMicros: fact.effectiveMicros } : {}),
    ...(fact.priceSource !== undefined ? { priceSource: fact.priceSource } : {}),
    ...(fact.tierFromInputTokens !== undefined
      ? { tierFromInputTokens: fact.tierFromInputTokens }
      : {}),
    ...(fact.cacheSavingsMicros !== undefined ? { cacheSavingsMicros: fact.cacheSavingsMicros } : {}),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Durable principal-attribution projection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The ledger row's declared subset of the one attribution projection.
 *
 * These are the path/id/family facts the usage record takes from the principal
 * chain. It deliberately does **not** include `attributed` or `policyGeneration`:
 * the row already carries those through its own `UsageAttribution` contract, so
 * duplicating them here would create a second home without changing a byte.
 */
export interface AttributionRecordUsage {
  /** The materialized org-unit path snapshot; emitted with the projection's `pathVersion: 1`. */
  readonly path?: string
  /** Always `1` for a local credential, beside {@link AttributionRecordUsage.path}. */
  readonly pathVersion?: 1
  /** Whether the principal was a human or a service account. */
  readonly principalType?: 'user' | 'service_account'
  /** The key that authenticated the request. */
  readonly keyId?: string
  /** The principal the key resolved to. */
  readonly principalId?: string
  /** The credential family that proved the principal; never inferred from an id. */
  readonly credentialFamily?: 'virtual_key' | 'oidc' | 'service_account' | 'workload' | 'ip'
}

/**
 * The principal attribution as the audit record embeds it.
 *
 * The top-level fields are exactly the audit record's declared identity keys:
 * `actor` and `orgId` are event-level, the rest are metadata (`principalPath`
 * being the audit name for the principal's `path`). The ledger row declares
 * its narrower subset through {@link AttributionRecord.usage}. No key is added
 * to, or dropped from, either durable shape by this projection.
 *
 * **`Principal.roles` is intentionally not carried into any durable shape.**
 * This is owner decision (a) of 2026-11-19: no named consumer exists yet,
 * and adding roles would change the hash-covered audit wire shape. A future
 * reader must not treat its absence as an accidental drop.
 *
 * **FOCUS allocation is a separate consumer contract and is deliberately
 * outside this projection.** `chargeback/src/focus.ts` derives `ResourceId` by
 * re-aggregating `StatementLine.path`, not from the request `Principal`; that
 * is a separate accounting re-aggregation, so it must not be "harmonised" with
 * this projection.
 */
export interface AttributionRecord {
  /** The event actor: `principalId ?? keyId ?? tenant`, exactly as the producer derived it. */
  readonly actor: string
  /** The event org: the principal's tenant, never a wire header. */
  readonly orgId: string
  /** Whether the principal was a human or a service account. */
  readonly principalType?: 'user' | 'service_account'
  /** The key that authenticated the request. */
  readonly keyId?: string
  /** The credential family that proved the principal. */
  readonly credentialFamily?: 'virtual_key' | 'oidc' | 'service_account' | 'workload' | 'ip'
  /** Whether the credential was attributable to a principal at all. */
  readonly attributed?: boolean
  /** The identity snapshot generation that admitted the request. */
  readonly policyGeneration?: string
  /** The audit metadata name for the principal's materialized path. */
  readonly principalPath?: string
  /** The declared ledger subset of the same projection, named for the row. */
  readonly usage: AttributionRecordUsage
}

/**
 * Project one admitted principal into every durable consumer's declared shape.
 *
 * One home for the tenant/id/path/family encoding: both the audit record and
 * the ledger row consume this, so a rename cannot silently blank one of them.
 * `roles` and FOCUS allocation are deliberately excluded — see
 * {@link AttributionRecord} for the owner decision.
 * @param principal - the principal admission verified.
 * @returns the audit identity fields plus the ledger's declared subset.
 */
export function attributionRecord(principal: Principal): AttributionRecord {
  const shared: Pick<AttributionRecord, 'principalType' | 'keyId' | 'credentialFamily'> = {
    ...(principal.principalType !== undefined ? { principalType: principal.principalType } : {}),
    ...(principal.keyId !== undefined ? { keyId: principal.keyId } : {}),
    ...(principal.credentialFamily !== undefined
      ? { credentialFamily: principal.credentialFamily }
      : {}),
  }
  return {
    actor: principal.principalId ?? principal.keyId ?? principal.tenant,
    orgId: principal.tenant,
    ...shared,
    ...(principal.attributed !== undefined ? { attributed: principal.attributed } : {}),
    ...(principal.policyGeneration !== undefined
      ? { policyGeneration: principal.policyGeneration }
      : {}),
    ...(principal.path !== undefined ? { principalPath: principal.path } : {}),
    usage: {
      ...shared,
      ...(principal.path !== undefined ? { path: principal.path, pathVersion: 1 as const } : {}),
      ...(principal.principalId !== undefined ? { principalId: principal.principalId } : {}),
    },
  }
}

/** One budget warning a caller can see without reading the body. */
export interface BudgetWarning {
  /** The organization. */
  readonly orgId: string
  /** Whether the target is an org unit, budget tag, key, or principal. */
  readonly targetKind: 'unit' | 'budget_tag' | 'key' | 'principal'
  /** The unit, tag, key, or principal id. */
  readonly targetId: string
  /** The window. */
  readonly window: '5hour' | 'daily' | 'weekly' | 'monthly'
  /** The window's start. */
  readonly windowStart: string
  /** The caller-facing scope label, e.g. `acme/eng`. */
  readonly scope: string
  /** The headroom left after this request, or 0 when it is exhausted. */
  readonly remainingMicros: number
  /** The `X-Gateway-Budget-Warning` value, ready to emit. */
  readonly header: string
}

/** What the `budget` phase observed about the request's budgets. */
export interface BudgetFacts {
  /** The amount reserved pre-flight, in micros. */
  readonly reservedMicros: number
  /** The warnings to emit once per `(target, window)`. */
  readonly warnings: readonly BudgetWarning[]
  /**
   * The credential's budget tags at request time, in the principal's order
   * (D88); every tag is an independent AND gate.
   *
   * Each entry is `{ id }` plus `name` when the snapshot knows one. An entry is
   * present for every tag, including a tag with no known name, so the list stays
   * index-aligned with the ids the ledger records. A reader that needs a tag and
   * its name reads this list, not the singular alias below.
   */
  readonly budgetTags?: readonly { readonly id: string; readonly name?: string }[]
  /**
   * The first budget tag's display name at request time, when one was known.
   *
   * @deprecated Use {@link budgetTags} (0-N, D88). Kept as the first-tag alias
   * for one format generation: it names the first tag that *has* a known name,
   * and it cannot say which tag that is.
   */
  readonly budgetTagName?: string
}

/**
 * Record the budget outcome for a request.
 * @param scope - the request scope.
 * @param facts - the reservation size and the warnings.
 */
export function setBudgetFacts(scope: RequestScope, facts: BudgetFacts): void {
  scope.setData(BUDGET_FACTS_KEY, facts)
}

/**
 * Read the budget outcome for a request.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no budget applied.
 */
export function budgetFacts(scope: RequestScope): BudgetFacts | undefined {
  return scope.getData(BUDGET_FACTS_KEY) as BudgetFacts | undefined
}

/**
 * Record the reservation so the `complete` phase can settle it.
 * @param scope - the request scope.
 * @param reservation - the reservation.
 */
export function setBudgetReservation(scope: RequestScope, reservation: unknown): void {
  scope.setData(BUDGET_RESERVATION_KEY, reservation)
}

/**
 * Read the reservation the `budget` phase took.
 * @param scope - the request scope.
 * @returns the reservation, or `undefined` when none was taken.
 */
export function budgetReservation<T = unknown>(scope: RequestScope): T | undefined {
  return scope.getData(BUDGET_RESERVATION_KEY) as T | undefined
}

/** What the HTTP layer observed of the response, for the audit record. */
export interface AuditResponseFacts {
  /** SHA-256 of the response text the client received. */
  readonly hash: string
  /** The response text; present only when full-payload capture is enabled. */
  readonly text?: string
  /** Whether the retained text was cut at the capture limit. */
  readonly truncated: boolean
  /** How many characters the response contained. */
  readonly chars: number
}

/**
 * Record the response digest the audit phase hashes into its record.
 * @param scope - the request scope.
 * @param facts - the digest and, when captured, the text.
 */
export function setAuditResponse(scope: RequestScope, facts: AuditResponseFacts): void {
  scope.setData(AUDIT_RESPONSE_KEY, facts)
}

/**
 * Read the response digest the audit phase records.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when nothing was captured.
 */
export function auditResponse(scope: RequestScope): AuditResponseFacts | undefined {
  return scope.getData(AUDIT_RESPONSE_KEY) as AuditResponseFacts | undefined
}

/**
 * Record the chained hash of the audit record appended for this request.
 *
 * Written by the audit producer after `chain.append`, so the HTTP layer can
 * resolve the span to exactly one record. A request with no audit record
 * leaves the key unset rather than carrying an invented value.
 * @param scope - the request scope.
 * @param hash - the record's `hash`, from the chain append.
 */
export function setAuditRecordHash(scope: RequestScope, hash: string): void {
  scope.setData(AUDIT_RECORD_HASH_KEY, hash)
}

/**
 * Read the chained hash of the audit record appended for this request.
 * @param scope - the request scope.
 * @returns the hash, or `undefined` when no audit record was appended.
 */
export function auditRecordHash(scope: RequestScope): string | undefined {
  const value = scope.getData(AUDIT_RECORD_HASH_KEY)
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Clause-level control context
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The scope-data key the control context is written under.
 *
 * A named approver is a fact about a *request*, never a header or a principal
 * attribute: no caller may promote itself to the human who approved a MANUAL
 * decision. The key is shared here — the plugin contract owns fact shapes — so
 * the guardrail/route phases that can supply the context and the audit phase
 * that consumes it never import each other.
 */
export const CONTROL_CONTEXT_KEY = 'gateway.control.context'

/**
 * The request facts a control verdict is derived from.
 *
 * `approver` is the named human a MANUAL binding requires. `modelClass` and
 * `residency` are the observed values checked against a clause's declared
 * requirements; when a requirement is declared but its observation is absent,
 * the verdict fails closed as INVALID rather than assuming compliance.
 */
export interface ControlContextFacts {
  /** The named human who approved a MANUAL decision. */
  readonly approver?: string
  /** The observed class of the serving model. */
  readonly modelClass?: string
  /** The observed residency of the request's data. */
  readonly residency?: string
}

/**
 * Record the control context for a request.
 * @param scope - the request scope.
 * @param facts - the observed approver, model class and residency.
 */
export function setControlContext(scope: RequestScope, facts: ControlContextFacts): void {
  scope.setData(CONTROL_CONTEXT_KEY, facts)
}

/**
 * Read the control context for a request.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no phase supplied a context.
 */
export function controlContext(scope: RequestScope): ControlContextFacts | undefined {
  return scope.getData(CONTROL_CONTEXT_KEY) as ControlContextFacts | undefined
}

/**
 * Record what the tool-call inspector observed.
 * @param scope - the request scope.
 * @param facts - the observation.
 */
export function setToolCallFacts(scope: RequestScope, facts: ToolCallFacts): void {
  scope.setData(TOOL_CALL_FACTS_KEY, facts)
}

/**
 * Read what the tool-call inspector observed.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no inspector ran.
 */
export function toolCallFacts(scope: RequestScope): ToolCallFacts | undefined {
  return scope.getData(TOOL_CALL_FACTS_KEY) as ToolCallFacts | undefined
}

/**
 * The policy modes a guardrail can run under (D-C06-8).
 *
 * One grammar, owned here: `GuardrailMode`, the data-plane and control-plane
 * validators, and the source-scan taxonomy gate all derive from this tuple
 * A fifth mode means one edit here, not a hunt for every re-enumeration.
 *
 * `revise` names the policy — the gateway revises the payload — rather than
 * the mechanism. `block-and-review` is deliberately absent: the mode is refused
 * at startup until the review queue exists (D-C06-3, D-C06-4), because a mode
 * that promises a human decision must not degrade into a log line.
 */
export const GUARDRAIL_MODES = ['monitor', 'revise', 'block', 'off'] as const

/** The policy mode a guardrail runs under (D-C06-8). */
export type GuardrailMode = (typeof GUARDRAIL_MODES)[number]

/**
 * Test whether a value is a supported guardrail mode.
 * @param value - the candidate.
 * @returns whether it is one of {@link GUARDRAIL_MODES}.
 */
export function isGuardrailMode(value: unknown): value is GuardrailMode {
  return typeof value === 'string' && (GUARDRAIL_MODES as readonly string[]).includes(value)
}

/** The moderation layer that produced a decision (D-C06-2). */
export type GuardrailLayer = 1 | 2 | 3

/**
 * The request surface that produced a decision.
 *
 * A surface is not a layer: `egressGuard`/`streamChunk` name *where* the check
 * ran, `GuardrailLayer` names *which mechanism* decided. Conflating them is
 * what made the old `tier` field ambiguous (D-C06-8).
 */
export type GuardrailSurface = 'egressGuard' | 'streamChunk'

/** Which content channel a hit came from. */
export type GuardrailChannel = 'text' | 'reasoning' | 'tool-call'

/**
 * The shape a detector category must have.
 *
 * The **set** of categories is declared by the rule pack, not by this module: a
 * deployment that adds a detector family (`credentials`, `cn-pii`, …) does not
 * change the fact contract. Only the shape is fixed, so a typo is rejected and
 * a policy key can never be an arbitrary string.
 */
export const GUARDRAIL_CATEGORY_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/**
 * Whether a value is a well-formed detector category.
 * @param value - the candidate.
 * @returns whether it matches the category grammar.
 */
export function isGuardrailCategory(value: unknown): value is string {
  return typeof value === 'string' && GUARDRAIL_CATEGORY_PATTERN.test(value)
}

/** One Layer-1 rule that matched on a request. */
export interface GuardrailHit {
  /** The rule's stable id, e.g. `pii.email`. */
  readonly ruleId: string
  /** The rule's category, which the mode matrix keys on. */
  readonly category: string
  /** Which phase caught it. */
  readonly surface: GuardrailSurface
  /** Which moderation layer decided. */
  readonly layer: GuardrailLayer
  /** How many times the rule matched. */
  readonly matches: number
  /** Which channel the match came from; absent on the request surface. */
  readonly channel?: GuardrailChannel
}

/**
 * What the content guardrail decided about one request.
 *
 * `mode` is recorded even when it is `off`: the design requires a disabled
 * control to be visible to an auditor, not merely absent.
 * `redactions` is a count, not a span list: the masked payload carries a
 * `[REDACTED:<rule>]` placeholder and `metadata_only` keeps only the hash, so
 * offsets would be evidence with no payload to point at (see D-C06-6).
 */
export interface GuardrailFacts {
  /** The mode in force when the decision was made. */
  readonly mode: GuardrailMode
  /** The strongest action the policy took. */
  readonly action: 'allow' | 'revise' | 'block'
  /** The phase that produced the decision. */
  readonly surface: GuardrailSurface
  /** The moderation layer that produced the decision. */
  readonly layer: GuardrailLayer
  /** The rule ids that fired, in evaluation order. */
  readonly ruleIds: readonly string[]
  /** The individual hits, with their counts. */
  readonly hits: readonly GuardrailHit[]
  /** How many spans were masked, summed over every surface. */
  readonly redactions: number
  /** The rule-set version in force; what an auditor reads instead of a pack id. */
  readonly policyVersion: string
  /** True when a detector could not be evaluated; never silently `clean`. */
  readonly degraded?: boolean
}

/**
 * The guardrail decision as a durable record embeds it.
 *
 * One shape for every serialized form that outlives the request: the audit
 * record embeds it whole, and the usage row embeds a declared subset of it
 * (see `guardrailFactsOf` in `@aifudogs/gateway-http`). `terminated` is derived
 * here, once, rather than restated by each consumer.
 */
export interface GuardrailDecisionRecord {
  /** The mode in force when the decision was made. */
  readonly mode: GuardrailMode
  /** The strongest action the policy took. */
  readonly action: 'allow' | 'revise' | 'block'
  /** The phase that produced the decision. */
  readonly surface: GuardrailSurface
  /** The moderation layer that produced the decision. */
  readonly layer: GuardrailLayer
  /** The rule ids that fired, in evaluation order. */
  readonly ruleIds: readonly string[]
  /** The individual hits, with their counts. */
  readonly hits: readonly GuardrailHit[]
  /** How many spans were masked, summed over every surface. */
  readonly redactions: number
  /** The rule-set version in force; what an auditor reads instead of a pack id. */
  readonly policyVersion: string
  /** True when the decision refused the request (the policy action was `block`). */
  readonly terminated: boolean
  /** True when a detector could not be evaluated; never silently `clean`. */
  readonly degraded?: boolean
}

/**
 * Project the request's facts into the serialized decision record.
 *
 * The single projection: adding a fact edits this function once, and both the
 * audit record and the usage row move with it.
 * @param facts - the decision the guardrail recorded.
 * @returns the record every durable consumer embeds.
 */
export function guardrailDecisionRecord(facts: GuardrailFacts): GuardrailDecisionRecord {
  return {
    mode: facts.mode,
    action: facts.action,
    surface: facts.surface,
    layer: facts.layer,
    ruleIds: facts.ruleIds,
    hits: facts.hits,
    redactions: facts.redactions,
    policyVersion: facts.policyVersion,
    terminated: facts.action === 'block',
    ...(facts.degraded !== undefined ? { degraded: facts.degraded } : {}),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Durable route-decision projection
// ─────────────────────────────────────────────────────────────────────────────

/** The route facts every durable consumer reads, as one projection input. */
export interface RouteDecisionFacts {
  /** The route the `route` phase resolved, when one exists. */
  readonly route?: RouteDecision
}

/**
 * The route decision as durable records embed it.
 *
 * One shape for every serialized form that outlives the request: the audit
 * record embeds it whole; the ledger row takes the `provider`/`region` subset
 * and the GenAI span selects named attributes. `servedModel` and `upstreamModel`
 * are two *names* in the audit schema kept for consumer compatibility — both
 * are derived from the one `route.model` field here, never kept in sync by
 * hand. No field is added to a consumer that does not already carry it (the
 * candidate, revision, intent and writeback facts stay in the audit producer
 * where they already appear).
 */
export interface RouteDecisionRecord {
  /** The model that actually served the request (also `X-Gateway-Model-Resolved`). */
  readonly servedModel?: string
  /** Alias of `servedModel`, kept so an existing consumer's projection does not change. */
  readonly upstreamModel?: string
  /** Why the route picked the served model. */
  readonly routeReason?: string
  /** The provider that served it. */
  readonly provider?: string
  /** The upstream base URL, when the route is a real provider call. */
  readonly upstream?: string
  /** The target's residency region, when the route declared one. */
  readonly region?: string
}

/**
 * Project one route decision into every durable consumer's shape.
 * @param facts - the resolved route, when one exists.
 * @returns exactly the audit metadata keys the route currently contributes.
 */
export function routeDecisionRecord(facts: RouteDecisionFacts): RouteDecisionRecord {
  const route = facts.route
  const servedModel = route?.model
  return {
    ...(servedModel !== undefined ? { servedModel, upstreamModel: servedModel } : {}),
    ...(route?.reason !== undefined ? { routeReason: route.reason } : {}),
    ...(route?.provider !== undefined ? { provider: route.provider } : {}),
    ...(route?.upstream !== undefined ? { upstream: route.upstream } : {}),
    ...(route?.region !== undefined ? { region: route.region } : {}),
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Durable cache-decision projection
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The cache facts the durable projections read.
 *
 * The three encodings are views of one decision, not three independent facts:
 * `mode` is the L1 store's verdict (the evidence view), `servedL1` is whether
 * an L1 entry was actually served (a single-flight replay counts), and
 * `providerCacheRead` is the provider's own cache-read signal (L0). A consumer
 * supplies only the signals it already reads today; no new state is invented.
 */
export interface CacheDecisionRecordFacts {
  /** The L1 store decision, when L1 ran. */
  readonly mode?: 'hit' | 'miss' | 'bypass'
  /** Whether an L1 entry was served, on a hit or a single-flight replay. */
  readonly servedL1?: boolean
  /** Whether the provider reported a cache read (L0). */
  readonly providerCacheRead?: boolean
}

/** The one cache decision as each durable consumer declares it. */
export interface CacheDecisionRecord {
  /** The audit boolean: true only when the L1 decision itself was a hit. */
  readonly hit: boolean
  /** The ledger enum: which layer's tokens the row accounts for. */
  readonly usageHit: 'gateway' | 'provider' | 'none'
  /** The span's `gateway.cache_layer` string. */
  readonly layer: 'L1' | 'L0' | 'none'
}

/**
 * Project one cache decision into the bool / enum / layer views.
 *
 * The layer is computed once and the ledger enum is derived from it; the audit
 * boolean keeps its existing, narrower meaning (L1 decision only). No new
 * cache states are introduced.
 * @param facts - the cache signals the caller already holds.
 * @returns the three named views of the one decision.
 */
export function cacheDecisionRecord(facts: CacheDecisionRecordFacts): CacheDecisionRecord {
  const layer: CacheDecisionRecord['layer'] = facts.servedL1 === true
    ? 'L1'
    : facts.providerCacheRead === true
      ? 'L0'
      : 'none'
  return {
    hit: facts.mode === 'hit',
    usageHit: layer === 'L1' ? 'gateway' : layer === 'L0' ? 'provider' : 'none',
    layer,
  }
}

/**
 * Record the guardrail decision for a request.
 * @param scope - the request scope.
 * @param facts - the decision.
 */
export function setGuardrailFacts(scope: RequestScope, facts: GuardrailFacts): void {
  scope.setData(GUARDRAIL_FACTS_KEY, facts)
}

/**
 * Read the guardrail decision for a request.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no guardrail ran.
 */
export function guardrailFacts(scope: RequestScope): GuardrailFacts | undefined {
  return scope.getData(GUARDRAIL_FACTS_KEY) as GuardrailFacts | undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Externally supplied intent classification
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The scope-data key an external intent classification is written under.
 *
 * The gateway deliberately does **not** build an intent classifier — that is a
 * product feature, not an evidence concern. A caller that already
 * classified the request writes the result here, together with the id and
 * version of the classifier that produced it. The audit phase then names that
 * evidence instead of inventing a label. Absent means unclassified, and
 * the record carries no intent field at all.
 */
export const INTENT_CLASSIFICATION_KEY = 'gateway.intent.classification'

/** An intent classification supplied by an external system. */
export interface IntentClassificationFacts {
  /** Stable id of the classifier that produced the result. */
  readonly classifierId: string
  /** Version of that classifier, so the result can be reproduced. */
  readonly classifierVersion: string
  /** The classification result (the label the caller chose). */
  readonly classification: string
}

/**
 * Record the externally supplied intent classification for a request.
 * @param scope - the request scope.
 * @param facts - the classifier identity and its result.
 */
export function setIntentClassification(scope: RequestScope, facts: IntentClassificationFacts): void {
  scope.setData(INTENT_CLASSIFICATION_KEY, facts)
}

/**
 * Read the externally supplied intent classification for a request.
 *
 * A malformed value is treated as absent: a typed seam must not let a bad
 * caller turn into a fabricated classification in the chain.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no classification was supplied.
 */
export function intentClassification(scope: RequestScope): IntentClassificationFacts | undefined {
  const value = scope.getData(INTENT_CLASSIFICATION_KEY) as IntentClassificationFacts | undefined
  if (value === undefined) return undefined
  return typeof value.classifierId === 'string'
    && typeof value.classifierVersion === 'string'
    && typeof value.classification === 'string'
    ? value
    : undefined
}

// ─────────────────────────────────────────────────────────────────────────────
// Response writeback
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The scope-data key the response writeback destination is written under.
 *
 * A caller that persisted the response to a downstream system records that
 * system here so the audit chain can close the loop from input to writeback.
 * Nothing in the shipped data plane writes this automatically: an absent value
 * is simply omitted.
 */
export const WRITEBACK_FACTS_KEY = 'gateway.writeback'

/** Where the response was written after the request completed. */
export interface WritebackFacts {
  /** The downstream system the response was written to. */
  readonly destination: string
}

/**
 * Record the response writeback destination for a request.
 * @param scope - the request scope.
 * @param facts - the destination.
 */
export function setWriteback(scope: RequestScope, facts: WritebackFacts): void {
  scope.setData(WRITEBACK_FACTS_KEY, facts)
}

/**
 * Read the response writeback destination for a request.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no writeback was recorded.
 */
export function writeback(scope: RequestScope): WritebackFacts | undefined {
  const value = scope.getData(WRITEBACK_FACTS_KEY) as WritebackFacts | undefined
  return value !== undefined && typeof value.destination === 'string' ? value : undefined
}
