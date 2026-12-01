// SPDX-License-Identifier: Apache-2.0
/**
 * The cache advisor's price-lookup seam and response envelope.
 *
 * The fallback chain and the JSON shape used to be written twice: once
 * in the CLI (reading `registry.yaml`) and once in the control plane (reading
 * its signed registry bundle). Both now call {@link economicsFor}; each passes
 * a price lookup that knows where its card comes from. The formula itself is
 * {@link cacheEconomics}, and this module owns the two derived multipliers.
 *
 * The property numbers agree on is: given the same rate card, the three
 * transports (CLI, data plane, control plane) serialize exactly the same
 * object — including the order of its keys and the exact reason literal.
 */

import { cacheEconomics } from './economics.ts'
import type { BreakEven } from './economics.ts'

/** The cache-relevant fields of a rate card, in USD per 1,000 tokens. */
export interface CacheAdvisorPriceCard {
  readonly inputPer1k: number
  readonly cacheReadPer1k?: number
  readonly cacheWritePer1k?: number
  readonly cacheWrite5mPer1k?: number
}

/**
 * Resolve a model's rate card.
 *
 * A lookup may throw its own, transport-native error for a model it does not
 * know or a card it cannot price; the CLI throws a `StartupError` and the
 * control plane throws a `GatewayError`. Returning `undefined` is only the
 * defensive case, which this module reports generically.
 */
export type CachePriceLookup = (model: string) => CacheAdvisorPriceCard | undefined

/** The multipliers derived from a model's rate card. */
export interface CacheAdvisorMultipliers {
  /** The uncached input price per million tokens. */
  readonly inputPer1M: number
  /** The write price relative to ordinary input, e.g. 1.25. */
  readonly writeMultiplier: number
  /** The read price relative to ordinary input, e.g. 0.1. */
  readonly readMultiplier: number
}

/**
 * Derive the cache multipliers from a model's rate card.
 *
 * The fallback order is part of the wire contract: a 5-minute write price
 * wins over the generic write price, which in turn wins over the input rate;
 * a missing read price is the input rate.
 *
 * @param model - the model whose card prices the prefix.
 * @param priceOf - the lookup that supplies the card.
 * @returns the input price per million and the write/read multipliers.
 */
export function multipliersOf(model: string, priceOf: CachePriceLookup): CacheAdvisorMultipliers {
  const pricing = priceOf(model)
  if (pricing === undefined || pricing.inputPer1k <= 0) {
    throw new Error(`model "${model}" has no input price, so the cache multipliers cannot be derived`)
  }
  const inputPer1k = pricing.inputPer1k
  const writePer1k = pricing.cacheWrite5mPer1k ?? pricing.cacheWritePer1k ?? inputPer1k
  const readPer1k = pricing.cacheReadPer1k ?? inputPer1k
  return {
    inputPer1M: inputPer1k * 1_000,
    writeMultiplier: writePer1k / inputPer1k,
    readMultiplier: readPer1k / inputPer1k,
  }
}

/** The advisor's answer, as the JSON shape all three transports share. */
export interface CacheAdvisorEnvelope extends CacheAdvisorMultipliers {
  readonly model: string
  readonly prefixTokens: number
  readonly calls: number
  readonly noCacheMicros?: number
  readonly cachedMicros?: number
  readonly savingsMicros?: number
  readonly worthwhile: boolean
  readonly breakEven: BreakEven | null
  readonly reason?: string
}

/** The literal used when a card prices reads at or above ordinary input. */
export const NO_READ_DISCOUNT_REASON = 'the rate card prices cache reads at or above the input rate'

/**
 * Price one prefix template from a rate card.
 *
 * A card with no read discount has no break-even: caching cannot pay off, and
 * that is an answer, not a division by zero.
 *
 * @param model - the model whose card prices the prefix.
 * @param prefixTokens - the stable prefix size.
 * @param calls - how many times the prefix is used.
 * @param priceOf - the lookup that supplies the card.
 * @returns the shared envelope.
 */
export function economicsFor(
  model: string,
  prefixTokens: number,
  calls: number,
  priceOf: CachePriceLookup,
): CacheAdvisorEnvelope {
  const multipliers = multipliersOf(model, priceOf)
  if (multipliers.readMultiplier >= 1) {
    return {
      model,
      prefixTokens,
      calls,
      ...multipliers,
      worthwhile: false,
      breakEven: null,
      reason: NO_READ_DISCOUNT_REASON,
    }
  }
  const result = cacheEconomics({ ...multipliers, prefixTokens, calls })
  return {
    model,
    prefixTokens,
    calls,
    ...multipliers,
    noCacheMicros: result.noCache.micros,
    cachedMicros: result.cached.micros,
    savingsMicros: result.savings.micros,
    worthwhile: result.worthwhile,
    breakEven: result.breakEven,
  }
}
