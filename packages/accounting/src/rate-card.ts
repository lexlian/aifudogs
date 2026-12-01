// SPDX-License-Identifier: Apache-2.0
/**
 * Effective-dated rate cards and the fixed multiplier composition order.
 *
 * The order is data because it is versioned: a historical statement must
 * re-derive under the same order it was computed with.
 *
 *   1. base rate per SKU and token class
 *   2. cache class (the cache-read / cache-write rates are part of the SKU)
 *   3. batch multiplier
 *   4. contract discount
 *   5. tenant-specific override
 *
 * A rate is per 1,000,000 tokens in the SKU's currency, which is numerically
 * micros per token, so every intermediate amount is an integer.
 */

import { addMoney, multiplyMoney, priceTokens, zero } from './money.ts'
import type { GatewayCurrency, Money } from './money.ts'
import type { UsageClasses } from './usage.ts'

/** The service tier a call is billed under. */
export type ServiceTier = 'sync' | 'batch'

/**
 * One long-context tier (D33).
 *
 * Anthropic and Gemini charge a higher rate once a request's **total input**
 * crosses a boundary. The tier applies from `fromInputTokens` upward, and the
 * last tier at or below the request's input wins. The base `SkuRate` fields are
 * the rates below the first boundary.
 */
export interface SkuTier {
  /** The inclusive lower bound on the request's total input tokens. */
  readonly fromInputTokens: number
  /** Per-million ordinary input tokens from this bound. */
  readonly inputPer1M: number
  /** Per-million output tokens from this bound. */
  readonly outputPer1M: number
  /** Per-million cache-read tokens; defaults to this tier's input rate. */
  readonly cacheReadPer1M?: number
  /** Per-million cache-write tokens; defaults to this tier's input rate. */
  readonly cacheWritePer1M?: number
  /** Per-million 5-minute cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite5mPer1M?: number
  /** Per-million 30-minute cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite30mPer1M?: number
  /** Per-million 1-hour cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite1hPer1M?: number
  /** Per-million 12-hour cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite12hPer1M?: number
  /** Per-million reasoning tokens; defaults to this tier's output rate. */
  readonly reasoningPer1M?: number
}

/** One SKU's rates. */
export interface SkuRate {
  /**
   * The currency the rates (and the priced amounts) are denominated in.
   * Defaults to USD, so an existing rate card is unchanged.
   */
  readonly currency?: GatewayCurrency
  /** Per-million ordinary input tokens, in the SKU's currency. */
  readonly inputPer1M: number
  /** Per-million output tokens. */
  readonly outputPer1M: number
  /** Per-million cache-read tokens; defaults to the input rate. */
  readonly cacheReadPer1M?: number
  /** Per-million cache-write tokens; defaults to the input rate. */
  readonly cacheWritePer1M?: number
  /** Per-million 5-minute cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite5mPer1M?: number
  /** Per-million 30-minute cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite30mPer1M?: number
  /** Per-million 1-hour cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite1hPer1M?: number
  /** Per-million 12-hour cache-write tokens; defaults to `cacheWritePer1M`. */
  readonly cacheWrite12hPer1M?: number
  /** Per-million reasoning tokens; defaults to the output rate. */
  readonly reasoningPer1M?: number
  /** The batch multiplier; defaults to 0.5. */
  readonly batchMultiplier?: number
  /**
   * Long-context tiers, in any order.
   *
   * Absent means one flat rate. The tier is selected from the request's
   * **total input** — ordinary, cache-read, and cache-write — which is the
   * count the provider itself uses for the boundary.
   */
  readonly tiers?: readonly SkuTier[]
}

/** One effective-dated rate card. */
export interface RateCard {
  /** The card version stamped on every usage record. */
  readonly version: string
  /** The first instant this card applies (ISO 8601). */
  readonly validFrom: string
  /** The instant it stops applying (ISO 8601, exclusive). */
  readonly validTo?: string
  /** The SKUs it prices. */
  readonly skus: Readonly<Record<string, SkuRate>>
}

/** The overrides layered on top of a card. */
export interface PricingOverrides {
  /** The service tier; defaults to `sync`. */
  readonly serviceTier?: ServiceTier
  /** The contract discount, 0..1. */
  readonly contractDiscount?: number
  /** The tenant-specific override, 0..1. */
  readonly tenantDiscount?: number
}

/** The priced result. */
export interface PricedUsage {
  /** The currency of all three amounts — the SKU's currency. */
  readonly currency: GatewayCurrency
  /** The SKU that priced it. */
  readonly skuId: string
  /** The rate-card version in force. */
  readonly rateCardVersion: string
  /** The undiscounted list cost. */
  readonly list: Money
  /** The cost after the batch and contract multipliers. */
  readonly effective: Money
  /** The cost after the tenant override. */
  readonly contract: Money
  /** The tier's lower bound that priced the request, when a tier applied. */
  readonly tierFromInputTokens?: number
}

/**
 * Build the SKU id for a route.
 *
 * The SKU is deliberately not the model name: two snapshots of a model can be
 * priced differently, and several models share a price band.
 * @param route - the route facts.
 * @returns the SKU id.
 */
export function skuId(route: {
  provider: string
  model: string
  snapshot?: string
  region?: string
  modality?: string
}): string {
  return [
    route.provider,
    route.model,
    route.snapshot ?? '-',
    route.region ?? '-',
    route.modality ?? 'text',
  ].join(':')
}

/**
 * Pick the rate card in force at an instant.
 *
 * The latest `validFrom` at or before the instant wins, and a card is only
 * eligible while it is inside its window. A gap is an error, not a zero rate:
 * silently billing nothing is exactly the failure a reconciliation target
 * cannot tolerate.
 * @param cards - the cards, in any order.
 * @param at - the instant.
 * @returns the card.
 * @throws {Error} when no card covers the instant.
 */
export function selectRateCard(cards: readonly RateCard[], at: Date): RateCard {
  let selected: RateCard | undefined
  for (const card of cards) {
    const from = new Date(card.validFrom)
    if (from > at) continue
    if (card.validTo !== undefined && at >= new Date(card.validTo)) continue
    if (selected === undefined || from > new Date(selected.validFrom)) selected = card
  }
  if (selected === undefined) throw new Error(`no rate card covers ${at.toISOString()}`)
  return selected
}

/** Validate a discount is in range. */
function discount(value: number | undefined): number {
  if (value === undefined) return 0
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`a discount must be between 0 and 1, got ${value}`)
  }
  return value
}

/**
 * Price one request's usage classes.
 * @param classes - the disjoint token classes.
 * @param sku - the SKU id.
 * @param card - the rate card in force.
 * @param overrides - the batch/contract/tenant overrides.
 * @returns the list, effective, and contract amounts.
 * @throws {Error} when the SKU is absent from the card.
 */
/**
 * The tier a request's input falls in.
 *
 * The count is **total input** (ordinary + cache read + cache write), matching
 * the boundary providers publish. The last boundary at or below the count wins;
 * a request below every boundary uses the base rate, and the search is
 * order-independent so a hand-written card cannot pick the wrong tier by
 * listing its entries unsorted.
 * @param rate - the SKU's rates.
 * @param totalInputTokens - the request's total input tokens.
 * @returns the tier, or `undefined` when the base rate applies.
 */
export function selectSkuTier(rate: SkuRate, totalInputTokens: number): SkuTier | undefined {
  if (rate.tiers === undefined || rate.tiers.length === 0) return undefined
  let selected: SkuTier | undefined
  for (const tier of rate.tiers) {
    if (!Number.isFinite(tier.fromInputTokens) || tier.fromInputTokens < 0) continue
    if (totalInputTokens < tier.fromInputTokens) continue
    if (selected === undefined || tier.fromInputTokens > selected.fromInputTokens) selected = tier
  }
  return selected
}

/**
 * Price one request's token classes.
 * @param classes - the normalized token classes.
 * @param sku - the SKU.
 * @param card - the card in force.
 * @param overrides - the batch/contract/tenant overrides.
 * @returns the list, effective, and contract amounts.
 * @throws {Error} when the SKU is absent from the card.
 */
export function priceClasses(
  classes: UsageClasses,
  sku: string,
  card: RateCard,
  overrides: PricingOverrides = {},
): PricedUsage {
  const rate = card.skus[sku]
  if (rate === undefined) throw new Error(`the rate card "${card.version}" does not price SKU "${sku}"`)
  const currency = rate.currency ?? 'USD'

  const totalInput = classes.input + classes.cacheRead + classes.cacheWrite
  const tier = selectSkuTier(rate, totalInput)
  // The tier carries a complete rate set; absent fields fall back within the
  // tier, never to the base tier's override.
  const inputRate = tier?.inputPer1M ?? rate.inputPer1M
  const outputRate = tier?.outputPer1M ?? rate.outputPer1M
  const cacheReadRate = tier === undefined
    ? (rate.cacheReadPer1M ?? rate.inputPer1M)
    : (tier.cacheReadPer1M ?? tier.inputPer1M)
  const cacheWriteRate = tier === undefined
    ? (rate.cacheWritePer1M ?? rate.inputPer1M)
    : (tier.cacheWritePer1M ?? tier.inputPer1M)
  const cacheWriteTtlRate = (ttl: string): number => {
    if (tier !== undefined) {
      if (ttl === '5m' && tier.cacheWrite5mPer1M !== undefined) return tier.cacheWrite5mPer1M
      if (ttl === '30m' && tier.cacheWrite30mPer1M !== undefined) return tier.cacheWrite30mPer1M
      if (ttl === '1h' && tier.cacheWrite1hPer1M !== undefined) return tier.cacheWrite1hPer1M
      if (ttl === '12h' && tier.cacheWrite12hPer1M !== undefined) return tier.cacheWrite12hPer1M
      return cacheWriteRate
    }
    if (ttl === '5m' && rate.cacheWrite5mPer1M !== undefined) return rate.cacheWrite5mPer1M
    if (ttl === '30m' && rate.cacheWrite30mPer1M !== undefined) return rate.cacheWrite30mPer1M
    if (ttl === '1h' && rate.cacheWrite1hPer1M !== undefined) return rate.cacheWrite1hPer1M
    if (ttl === '12h' && rate.cacheWrite12hPer1M !== undefined) return rate.cacheWrite12hPer1M
    return cacheWriteRate
  }
  const reasoningRate = tier === undefined
    ? (rate.reasoningPer1M ?? rate.outputPer1M)
    : (tier.reasoningPer1M ?? tier.outputPer1M)
  const reasoningPriced = tier === undefined ? rate.reasoningPer1M !== undefined : tier.reasoningPer1M !== undefined
  // Reasoning tokens are a subset of output; charging both at the output rate
  // would double count them.
  const ordinaryOutput = Math.max(0, classes.output - (reasoningPriced ? classes.reasoning : 0))

  let list = zero(currency)
  list = addMoney(list, priceTokens(classes.input, inputRate, currency))
  list = addMoney(list, priceTokens(classes.cacheRead, cacheReadRate, currency))
  // A TTL class prices at its own rate; a total without classes is the
  // `none` class. The total is never added on top of the classes (D-BILL-3).
  const writeClasses = classes.cacheWriteTtls !== undefined && classes.cacheWriteTtls.length > 0
    ? classes.cacheWriteTtls
    : classes.cacheWrite > 0
      ? [{ ttl: 'none' as const, tokens: classes.cacheWrite }]
      : []
  for (const writeClass of writeClasses) {
    list = addMoney(list, priceTokens(writeClass.tokens, cacheWriteTtlRate(writeClass.ttl), currency))
  }
  list = addMoney(list, priceTokens(ordinaryOutput, outputRate, currency))
  if (reasoningPriced) {
    list = addMoney(list, priceTokens(classes.reasoning, reasoningRate, currency))
  }

  const batch = (overrides.serviceTier ?? 'sync') === 'batch' ? (rate.batchMultiplier ?? 0.5) : 1
  const contract = discount(overrides.contractDiscount)
  const tenant = discount(overrides.tenantDiscount)

  const effective = multiplyMoney(list, batch * (1 - contract))
  const negotiated = multiplyMoney(effective, 1 - tenant)

  return {
    currency,
    skuId: sku,
    rateCardVersion: card.version,
    list,
    effective,
    contract: negotiated,
    ...(tier !== undefined ? { tierFromInputTokens: tier.fromInputTokens } : {}),
  }
}
