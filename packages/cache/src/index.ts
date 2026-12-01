// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-cache` — L0 prompt-cache awareness and the L1 store.
 *
 * | Concern | Module |
 * |---|---|
 * | Canonical request identity and the store key | {@link canonical.ts} |
 * | The provider-agnostic plan (segmentation, hash, breakpoints) | {@link plan.ts} |
 * | The Anthropic `cache_control` adapter | {@link anthropic.ts} |
 * | The OpenAI `prompt_cache_key` adapter | {@link openai.ts} |
 * | The prefix-discipline linter | {@link lint.ts} |
 * | The cache economics advisor and its price-lookup seam | {@link economics.ts}, {@link advisor.ts} |
 * | The minimum-prefix check | {@link min-prefix.ts} |
 * | The L1 store (memory LRU, Redis) | {@link store.ts} |
 * | Single-flight for a hot key | {@link single-flight.ts} |
 */

export { canonicalJson, canonicalRequestHash, canonicalRequestText, canonicalValue, cacheKey, prefixHashFor } from './canonical.ts'
export type { CacheKeyInput } from './canonical.ts'

// The base policy grammar and its defaults live in core; re-exported here
// so first-party-plugins, cli and every deep importer keep the same
// `@aifudogs/gateway-cache` import path.
export {
  DEFAULT_L0_POLICY,
  DEFAULT_L1_POLICY,
  DEFAULT_MIN_PREFIX_TOKENS,
  OPEN_AI_TTL_VALUES,
} from '@aifudogs/gateway-core'
export type {
  CachePolicy,
  CacheStyle,
  CacheTtl,
  L0Policy,
  L1Policy,
  OpenAiCacheMode,
  OpenAiTtl,
} from '@aifudogs/gateway-core'

export {
  belowMinimumReason,
  cacheableTokens,
  cacheStyleFor,
  minPrefixVerdict,
  planPrefix,
  resolveOpenAiCache,
  resolveOpenAiFields,
} from './plan.ts'
export type {
  BreakpointTargets,
  OpenAiCacheConfig,
  PlanOptions,
  PrefixInput,
  PrefixPlan,
} from './plan.ts'

export { isCacheable, resolveCachePolicy } from './policy.ts'
export type {
  CachePolicyConfig,
  CacheabilityContext,
  CacheabilityPhase,
  ResolvedCachePolicy,
  ResolvedL0Policy,
  ResolvedL1Policy,
} from './policy.ts'

export { applyAnthropicBreakpoints, anthropicPrefixInput } from './anthropic.ts'
export type { AnthropicBlock, AnthropicBody, AnthropicBreakpointResult } from './anthropic.ts'

export { applyOpenAiCacheFields } from './openai.ts'
export type { OpenAiCacheOptions, OpenAiCacheResult } from './openai.ts'

export { formatFindings, lintPrefix, lintSegmentation } from './lint.ts'
export type { LintFinding, VolatileKind } from './lint.ts'

export { breakEvenReads, cacheEconomics } from './economics.ts'
export type { BreakEven, CacheEconomics, CacheMultipliers, CacheScenario } from './economics.ts'

// One envelope and one fallback chain, shared by the CLI, the data
// plane and the control plane. Each adapter supplies only its price lookup.
export { economicsFor, multipliersOf, NO_READ_DISCOUNT_REASON } from './advisor.ts'
export type {
  CacheAdvisorEnvelope,
  CacheAdvisorMultipliers,
  CacheAdvisorPriceCard,
  CachePriceLookup,
} from './advisor.ts'

export { checkMinPrefix } from './min-prefix.ts'
export type { MinPrefixPolicy, MinPrefixReport } from './min-prefix.ts'

export { MemoryCacheStore, RedisCacheStore } from './store.ts'
export type { CacheEntry, CacheStats, CacheStore, MemoryCacheStoreOptions, RedisCacheLike } from './store.ts'

export { SingleFlight } from './single-flight.ts'
export type { SingleFlightOptions } from './single-flight.ts'

export { segmentPrefix } from './prefix.ts'
export type { PrefixSegmentation, SegmentOptions } from './prefix.ts'
