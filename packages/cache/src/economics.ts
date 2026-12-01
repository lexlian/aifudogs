// SPDX-License-Identifier: Apache-2.0
/**
 * The cache economics advisor.
 *
 * A cache write costs more than ordinary input. If the prefix is not read
 * again before its TTL expires, caching loses money. The advisor answers the
 * only question that matters for a template:
 *
 *   break_even_reads = (write_multiplier − 1) / (1 − read_multiplier)
 *
 * The worked example (Anthropic 5-minute write, 0.1× read) is a golden test.
 */

import { addMoney, money, multiplyMoney, priceTokens } from '@aifudogs/gateway-accounting'
import type { Money } from '@aifudogs/gateway-accounting'

/** The multipliers a provider charges for a cached prefix. */
export interface CacheMultipliers {
  /** The write price relative to ordinary input, e.g. 1.25. */
  readonly writeMultiplier: number
  /** The read price relative to ordinary input, e.g. 0.1. */
  readonly readMultiplier: number
}

/** The break-even result. */
export interface BreakEven {
  /** The exact number of reads needed to recover the write premium. */
  readonly exact: number
  /** The number of reads, rounded up to a whole call. */
  readonly reads: number
}

/**
 * Compute the break-even read count.
 * @param multipliers - the provider's write and read multipliers.
 * @returns the exact and rounded read counts.
 * @throws {Error} when a multiplier is out of range or reads are not discounted.
 */
export function breakEvenReads(multipliers: CacheMultipliers): BreakEven {
  const { writeMultiplier, readMultiplier } = multipliers
  if (writeMultiplier < 1) throw new Error('a cache write multiplier cannot be below 1')
  if (readMultiplier < 0 || readMultiplier >= 1) throw new Error('a cache read multiplier must be in [0, 1)')
  const exact = (writeMultiplier - 1) / (1 - readMultiplier)
  return { exact, reads: Math.ceil(exact) }
}

/** The scenario the advisor evaluates. */
export interface CacheScenario extends CacheMultipliers {
  /** The uncached input price per million tokens. */
  readonly inputPer1M: number
  /** The stable prefix size in tokens. */
  readonly prefixTokens: number
  /** The total number of times the prefix is used (the first use is the write). */
  readonly calls: number
}

/** The advisor's answer. */
export interface CacheEconomics {
  /** The cost without caching. */
  readonly noCache: Money
  /** The cost with one write and the remaining calls as reads. */
  readonly cached: Money
  /** The saving (negative when caching loses money). */
  readonly savings: Money
  /** Whether caching is cheaper for this call count. */
  readonly worthwhile: boolean
  /** The break-even read count. */
  readonly breakEven: BreakEven
}

/**
 * Compare caching with not caching for one prefix template.
 * @param scenario - the prefix, its price, and its call count.
 * @returns the comparison.
 * @throws {Error} when `calls` is below 1.
 */
export function cacheEconomics(scenario: CacheScenario): CacheEconomics {
  if (scenario.calls < 1) throw new Error('a cache scenario needs at least one call')
  const base = priceTokens(scenario.prefixTokens, scenario.inputPer1M)
  const noCache = multiplyMoney(base, scenario.calls)
  const write = multiplyMoney(base, scenario.writeMultiplier)
  const reads = multiplyMoney(base, scenario.readMultiplier * Math.max(0, scenario.calls - 1))
  const cached = addMoney(write, reads)
  return {
    noCache,
    cached,
    savings: money(noCache.micros - cached.micros),
    worthwhile: cached.micros < noCache.micros,
    breakEven: breakEvenReads(scenario),
  }
}
