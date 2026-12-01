// SPDX-License-Identifier: Apache-2.0
/**
 * The minimum-prefix check, now just a formatting adapter.
 *
 * The verdict and the cacheable-region rounding belong to `plan.ts`, which is
 * the one owner of the below-minimum reason and of the single invalid-increment
 * policy (round down on a floor of one). This module only shapes that verdict
 * into the report the console/CLI helpers expect; it declares no policy of its
 * own. It is kept until the export's fate is decided.
 */

import { DEFAULT_MIN_PREFIX_TOKENS } from '@aifudogs/gateway-core'
import { cacheableTokens, minPrefixVerdict } from './plan.ts'

/** The threshold policy. */
export interface MinPrefixPolicy {
  /** The provider's minimum cacheable prefix; defaults to 1,024. */
  readonly minimum?: number
  /** The cacheable-region granularity; defaults to 128. */
  readonly increment?: number
}

/** The check's result. */
export interface MinPrefixReport {
  /** The prefix size in tokens. */
  readonly tokens: number
  /** The configured minimum. */
  readonly minimum: number
  /** Whether the prefix is cacheable. */
  readonly cacheable: boolean
  /** The cacheable region after rounding down to the increment. */
  readonly cacheableTokens: number
  /** The warning, when the prefix is below the minimum. */
  readonly warning?: string
}

/**
 * Check a prefix against the provider minimum.
 * @internal — no production caller yet; tested in `cache/tests/cache.spec.ts`
 * and `cache/tests/min-prefix-verdict.spec.ts`. The component doc that
 * names the console/CLI as consumers describes an intended, not a shipped,
 * caller; this adapter is kept as the formatting seam those consumers would use.
 * @param tokens - the stable prefix size.
 * @param policy - the threshold policy.
 * @returns the report, with the plan's verdict and rounded token count.
 */
export function checkMinPrefix(tokens: number, policy: MinPrefixPolicy = {}): MinPrefixReport {
  const minimum = policy.minimum ?? DEFAULT_MIN_PREFIX_TOKENS
  const increment = policy.increment ?? 128
  if (tokens < 0) throw new Error('a prefix cannot have a negative token count')
  const verdict = minPrefixVerdict(tokens, minimum)
  return {
    tokens,
    minimum,
    cacheable: verdict.cacheable,
    cacheableTokens: cacheableTokens(tokens, { increment }),
    ...(verdict.reason !== undefined ? { warning: verdict.reason } : {}),
  }
}
