// SPDX-License-Identifier: Apache-2.0
/**
 * One usage record, built in one place.
 *
 * Chat and the Anthropic Messages passthrough used to build the same record
 * independently. They had already drifted: only chat carried `budgetTagName`,
 * and only chat carried the guardrail facts the audit record needs, so a row
 * from `/v1/messages` said nothing about the guardrail that may have revised
 * its body. The builder here owns the record's shape; counters, metrics and
 * the sink stay with the caller, because the two routes publish in a
 * different order (the passthrough writes its row after relaying the body,
 * chat writes it before its `200`).
 */

import { estimateTextTokens, UsageAccumulator } from '@aifudogs/gateway-core'
import type {
  Principal,
  RequestUsage,
  TokenUsage,
  UsageAttribution,
  UsageCacheFacts,
  UsageCompressionFacts,
  UsageGuardrailFacts,
  UsageOutcome,
  UsagePrice,
} from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import {
  attributionRecord,
  billingFacts,
  billingPriceOf,
  budgetFacts,
  cacheDecisionRecord,
  cacheFacts,
  compressionFacts,
  guardrailDecisionRecord,
  guardrailFacts,
  routeDecisionRecord,
} from '@aifudogs/gateway-plugin'
import type { BillingFact, RequestScope } from '@aifudogs/gateway-plugin'

/** What a gateway cache hit avoided, for the record's counterfactual. */
export interface CacheHitFact {
  /** The provider usage block the stored response carried. */
  readonly usage?: TokenUsage
}

/** The per-process totals the console reads. */
export class UsageCounters {
  private recordCount = 0
  private inputTokenCount = 0
  private cacheReadTokenCount = 0
  private l0HitCount = 0
  private l0MissCount = 0
  private guardrailTerminationCount = 0

  /** How many records were settled. */
  get records(): number {
    return this.recordCount
  }

  /** Input tokens over every settled record. */
  get inputTokens(): number {
    return this.inputTokenCount
  }

  /** Provider cache-read tokens over every settled record. */
  get cacheReadTokens(): number {
    return this.cacheReadTokenCount
  }

  /** Provider calls the provider reported a prompt-cache read for (L0 hits). */
  get l0Hits(): number {
    return this.l0HitCount
  }

  /**
   * Provider calls with no prompt-cache read.
   *
   * A gateway (L1) hit made no provider call at all, so it is neither an L0 hit
   * nor an L0 miss — the same rule the Prometheus counters and the console's
   * telemetry use.
   */
  get l0Misses(): number {
    return this.l0MissCount
  }

  /** How many records a guardrail terminated. */
  get guardrailTerminations(): number {
    return this.guardrailTerminationCount
  }

  /** Add one settled record to the totals. */
  count(record: RequestUsage): void {
    this.recordCount++
    this.inputTokenCount += record.usage.inputTokens
    this.cacheReadTokenCount += record.usage.cacheReadTokens ?? 0
    if (record.cache?.hit !== 'gateway' && record.usage.inputTokens > 0) {
      if ((record.usage.cacheReadTokens ?? 0) > 0) this.l0HitCount++
      else this.l0MissCount++
    }
    if (record.terminatedByGuardrail) this.guardrailTerminationCount++
  }
}

/**
 * The budget facts an attribution reads, as the `budget` phase recorded them.
 *
 * Declared structurally so this module does not depend on the facts' whole
 * shape; {@link BudgetFacts} satisfies it.
 */
export interface AttributionTagFacts {
  /**
   * Every tag the credential carried at request time, in the principal's order
   * (D88). An entry is present for a tag whose name was unknown, with
   * `name` omitted.
   */
  readonly budgetTags?: readonly { readonly id: string; readonly name?: string }[]
  /**
   * The first tag's display name.
   *
   * @deprecated Use {@link budgetTags}; honoured only when the list is absent,
   * so a one-tag reader from the previous format generation still gets a name.
   */
  readonly budgetTagName?: string
}

/**
 * The attribution vector the principal chain contributes to a usage record.
 *
 * **The tag lists.** `budgetTagIds` always carries every tag the principal had,
 * in its order; a principal that carries only the deprecated singular alias is
 * written as a one-element list (D88). `budgetTagNames` is written only
 * when **every** name was known at request time: the field is index-aligned with
 * the ids, and a partial list would have to invent a pairing, so it is omitted
 * instead and the ids stay authoritative for a closed row. The singular aliases
 * remain for one format generation: `budgetTagId` is `budgetTagIds[0]`, and
 * `budgetTagName` is the first name that was known — the arrays, not the alias,
 * are what pair a name with an id.
 * @param principal - the admitted principal, when one exists.
 * @param facts - the budget tags the `budget` phase recorded, when it ran.
 * @returns the attribution, or `undefined` for an unattributed request.
 */
export function attributionOf(
  principal: Principal | undefined,
  facts?: AttributionTagFacts,
): UsageAttribution | undefined {
  if (principal === undefined) return undefined
  const ids = principal.budgetTags !== undefined && principal.budgetTags.length > 0
    ? principal.budgetTags
    : principal.budgetTagId === undefined ? [] : [principal.budgetTagId]
  const names: string[] = []
  let firstKnown: string | undefined
  let everyNameKnown = ids.length > 0
  for (const id of ids) {
    const name = facts?.budgetTags?.find(tag => tag.id === id)?.name
    if (name === undefined) {
      everyNameKnown = false
      continue
    }
    if (firstKnown === undefined) firstKnown = name
    names.push(name)
  }
  const aliasName = firstKnown ?? facts?.budgetTagName
  return {
    orgId: principal.tenant,
    // D81: the row is attributed to ONE node; the path is the snapshot that
    // carries its lineage. The four legacy ids are read, never written.
    ...(principal.orgUnitId !== undefined ? { orgUnitId: principal.orgUnitId } : {}),
    // The row declares its subset of the one attribution projection —
    // `path`+`pathVersion:1`, `principalType`, `keyId`, `principalId` and
    // `credentialFamily`. D26–D27: the path is the immutable snapshot a
    // closed period reads, and version 1 is for a local credential (a
    // control-plane credential can carry the unit's real version later).
    ...attributionRecord(principal).usage,
    ...(ids.length > 0 ? { budgetTagIds: [...ids] } : {}),
    ...(everyNameKnown ? { budgetTagNames: names } : {}),
    ...(ids[0] !== undefined ? { budgetTagId: ids[0] } : {}),
    ...(aliasName !== undefined ? { budgetTagName: aliasName } : {}),
    // D-attribution: these two remain facts the resolver carried, so a closed
    // row is reproducible. They are deliberately outside this projection's
    // declared ledger subset, so the row's own contract still carries
    // them and no closed-row byte moves.
    ...(principal.attributed !== undefined ? { attributed: principal.attributed } : {}),
    ...(principal.policyGeneration !== undefined
      ? { policyGeneration: principal.policyGeneration }
      : {}),
  }
}

/**
 * The cache facts the `cacheLookup` phase recorded, plus how the request hit.
 * @param scope - the request scope.
 * @param hit - `gateway` for an L1 replay, `provider` for a provider cache
 *   read, `none` otherwise.
 * @param avoided - the stored usage block a gateway hit avoided.
 * @returns the cache facts, or `undefined` when there is nothing to record.
 */
export function cacheFactsOf(
  scope: RequestScope,
  hit: UsageCacheFacts['hit'],
  avoided?: CacheHitFact,
): UsageCacheFacts | undefined {
  const cache = cacheFacts(scope)
  if (cache === undefined && hit === 'none') return undefined
  return {
    ...(cache?.prefixHash !== undefined ? { prefixHash: cache.prefixHash } : {}),
    ...(cache?.stableChars !== undefined ? { stableChars: cache.stableChars } : {}),
    ...(cache?.eligible !== undefined ? { eligible: cache.eligible } : {}),
    ...(cache?.reason !== undefined ? { reason: cache.reason } : {}),
    ...(cache?.namespace !== undefined ? { namespace: cache.namespace } : {}),
    ...(cache?.breakpoints !== undefined ? { breakpoints: cache.breakpoints } : {}),
    ...(avoided?.usage?.inputTokens !== undefined ? { avoidedInputTokens: avoided.usage.inputTokens } : {}),
    ...(avoided?.usage?.outputTokens !== undefined ? { avoidedOutputTokens: avoided.usage.outputTokens } : {}),
    hit,
  }
}

/**
 * The guardrail decision the `egressGuard`/`streamChunk` surfaces recorded,
 * projected to the usage row's declared subset of `GuardrailDecisionRecord`.
 * @param scope - the request scope.
 * @returns the facts, or `undefined` when no guardrail ran.
 */
export function guardrailFactsOf(scope: RequestScope): UsageGuardrailFacts | undefined {
  const facts = guardrailFacts(scope)
  if (facts === undefined) return undefined
  // The usage row is billing, not evidence, so it declares the subset of the
  // decision it carries: `hits` stays in the audit record (the row's `ruleIds`
  // is enough to attribute a charge), and the derived `terminated` flag is not
  // repeated because the row's own `terminatedByGuardrail` is settled from the
  // request outcome. Naming the omission here makes it a contract rather than
  // drift (D3).
  const { hits: _hits, terminated: _terminated, ...row } = guardrailDecisionRecord(facts)
  return row
}

/**
 * The billing fields a settled record carries, projected from the `complete`
 * phase's fact.
 *
 * This is the HTTP-facing name of the **one** projection: both data-plane
 * routes spread its result, so a price field cannot be dropped by one of them.
 * The implementation is {@link billingPriceOf} in the plugin contract, where
 * the audit producer consumes the same named fields; FOCUS stays a separate,
 * documented re-aggregation. The two routes used to build the row by hand and
 * had already drifted — `/v1/messages` lost `tierFromInputTokens`,
 * `cacheSavingsMicros` and `unpricedReason`, and both lost `skuId`, which left
 * every reconciled row in one `unknown` bucket.
 *
 * The branches are exhaustive over {@link BillingFact}: a priced fact carries
 * the cost triple and the cache counterfactual; an unpriced one carries the
 * reason and **no** amount, because zero would be a fabricated price.
 * @param fact - the fact the `complete` phase attached, if any.
 * @returns the price fields for the ledger row; empty when nothing priced it.
 */
export function billingOf(fact: BillingFact | undefined): UsagePrice {
  // The implementation lives in the plugin contract, where the audit
  // producer (which cannot depend on `http`) consumes the same named fields.
  // This is the HTTP-facing name of that one projection, kept here because
  // both data-plane routes project the price at their sink.
  return billingPriceOf(fact)
}

/** Everything the builder reads from the request's settled state. */
export interface BuildUsageRecordInput {
  readonly scope: RequestScope
  readonly request: GatewayRequest
  /** The status the client received, when the caller knows it before settling. */
  readonly status?: number
  /**
   * The model that served the request, when the caller must override the
   * accumulator's route.
   *
   * A refusal raised before dispatch has no route to report: the caller passes
   * the empty string so the row does not credit the address the client typed.
   */
  readonly servedModel?: string
  /** The accumulator that observed the provider's usage block. */
  readonly usage: UsageAccumulator
  /** An abnormal ending the chunk stream could not express. */
  readonly outcome?: UsageOutcome
  /** The L1 entry a gateway hit replayed. */
  readonly cacheHit?: CacheHitFact
  /** The route name, for callers that label their metrics from this record. */
  readonly route?: string
}

/**
 * Build the one usage record both data-plane routes write.
 *
 * The builder builds; it does not count, emit or write. The caller owns those
 * because their ordering differs between the two routes.
 * @param input - the settled request facts.
 * @returns the ledger record.
 */
export function buildUsageRecord(input: BuildUsageRecordInput): RequestUsage {
  const { scope, request, usage } = input
  if (input.outcome !== undefined) usage.mark(input.outcome)
  const principal = scope.principal
  const serviceTier = billingFacts(scope)?.serviceTier
  // The ledger's cache enum is one named view of the shared decision, not
  // a second hand-written bool/enum/layer triad. The provider signal is the
  // same block this builder already read for the hit kind.
  const cacheRecord = cacheDecisionRecord({
    servedL1: input.cacheHit !== undefined,
    providerCacheRead: (usage.observedUsage?.cacheReadTokens ?? 0) > 0,
  })
  const cache = cacheFactsOf(scope, cacheRecord.usageHit, input.cacheHit)
  const compression = compressionFacts(scope)
  const guardrail = guardrailFactsOf(scope)
  const attribution = attributionOf(principal, budgetFacts(scope))
  // The row's route attribution is the declared subset of the one route
  // projection — `provider` and `region` only. The served model still comes
  // from the accumulator's `recordRoute`, which is this row's own seam.
  const route = routeDecisionRecord(request.route === undefined ? {} : { route: request.route })
  const record = usage.settle({
    requestId: scope.requestId,
    tenant: scope.tenant,
    model: request.model,
    ...(route.provider !== undefined ? { provider: route.provider } : {}),
    ...(route.region !== undefined ? { region: route.region } : {}),
    ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.servedModel !== undefined ? { servedModel: input.servedModel } : {}),
    // A gateway hit made no provider call, so there is nothing to estimate and
    // the zero is exact, not a guess.
    estimatedInputTokens: input.cacheHit !== undefined
      ? 0
      : request.messages.reduce(
        (total, message) => total + estimateTextTokens(message.content),
        0,
      ),
    ...(cache !== undefined ? { cache } : {}),
    // Spread the canonical fact instead of naming its fields. A fact added
    // to `UsageCompressionFacts` now reaches the ledger row without a fourth
    // hand-written copy; `satisfies` keeps this projection checked at the seam.
    // Producers never set an explicit `undefined` key, so the serialized JSON
    // is byte-identical to the old field-by-field projection.
    ...(compression !== undefined
      ? { compression: { ...compression } satisfies UsageCompressionFacts }
      : {}),
    ...(guardrail !== undefined ? { guardrail } : {}),
    ...(attribution !== undefined ? { attribution } : {}),
  })
  // A gateway hit's zero-token count is exact, not a pre-flight estimate: the
  // provider was never called, and saying otherwise would put a fabricated
  // figure on the ledger row.
  return input.cacheHit !== undefined ? { ...record, estimated: false } : record
}
