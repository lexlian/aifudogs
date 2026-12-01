// SPDX-License-Identifier: Apache-2.0
/**
 * The cache policy's base types and defaults.
 *
 * `@aifudogs/gateway-cache` and the HTTP transport both depend on core, so the
 * shared value types live here and no package edge moves. The cache package
 * re-exports them, which keeps every existing consumer's import path —
 * `@aifudogs/gateway-cache` — unchanged.
 *
 * This module is deliberately inert: it declares the grammar and the single
 * numeric defaults. The deployment/registry merge lives in the cache package's
 * `policy.ts`, and the request-time verdict in `plan.ts`.
 */

/** The wire family a provider caches with. */
export const CACHE_STYLE_VALUES = ['anthropic', 'openai', 'none'] as const
export type CacheStyle = (typeof CACHE_STYLE_VALUES)[number]

/** The provider TTL a breakpoint asks for. */
export const CACHE_TTL_VALUES = ['5m', '1h'] as const
export type CacheTtl = (typeof CACHE_TTL_VALUES)[number]

/** How OpenAI's cache mode is set (gpt-5.6+); older models are implicit-only. */
export const OPEN_AI_MODE_VALUES = ['implicit', 'explicit'] as const
export type OpenAiCacheMode = (typeof OPEN_AI_MODE_VALUES)[number]

/** The L1 backends a deployment may select. */
export const L1_STORE_VALUES = ['memory', 'redis'] as const
export type L1Store = (typeof L1_STORE_VALUES)[number]

/** The only lifetimes `prompt_cache_options.ttl` accepts. */
export const OPEN_AI_TTL_VALUES = ['30m', '12h'] as const
export type OpenAiTtl = (typeof OPEN_AI_TTL_VALUES)[number]

/** Both provider families' minimum today; a model may override it. */
export const DEFAULT_MIN_PREFIX_TOKENS = 1_024

/** L0 — provider-native prompt-cache policy. */
export interface L0Policy {
  /** Whether the gateway may place markers. Defaults to `true` once a route opts in. */
  readonly enabled?: boolean
  /** The wire family; defaults to the provider family's style. */
  readonly style?: CacheStyle
  /** The provider's minimum cacheable prefix, overriding the family default. */
  readonly minPrefixTokens?: number
  /**
   * The provider's cacheable-region granularity, overriding the family default
   * (128 for OpenAI, 1 for Anthropic). A registry model declares it when its
   * provider caches in coarser or finer blocks than its family normally does.
   */
  readonly increment?: number
  /** The maximum markers per request; both families allow four. */
  readonly maxBreakpoints?: number
  /** The Anthropic breakpoint TTL. */
  readonly ttl?: CacheTtl
  /** OpenAI's cache mode; `implicit` keeps the provider's own breakpoint. */
  readonly openAiMode?: OpenAiCacheMode
  /** OpenAI's cache lifetime, for models that support `prompt_cache_options`. */
  readonly openAiTtl?: OpenAiTtl
  /** Whether the model advertises `prompt_cache_options` support (gpt-5.6+). */
  readonly supportsOptions?: boolean
}

/** L1 — the gateway response cache (D-C5, D-C6, D-C7). */
export interface L1Policy {
  /** Defaults to `false`: a response cache is a correctness surface. */
  readonly enabled?: boolean
  /** Entry lifetime; defaults to five minutes, because model behaviour drifts. */
  readonly ttlSeconds?: number
  /** The LRU's entry bound. */
  readonly maxEntries?: number
  /** The largest response the collector will store. */
  readonly maxEntryBytes?: number
  /** `memory` (single binary) or `redis` (shared across instances). */
  readonly store?: L1Store
  /** Bumped when canonicalization changes; invalidates old entries. */
  readonly keySaltVersion?: number
  /** Whether a streamed response may be cached (D-C6). */
  readonly streaming?: boolean
}

/** The whole cache policy, as the deployment config carries it. */
export interface CachePolicy {
  readonly l0?: L0Policy
  readonly l1?: L1Policy
}

/** The defaults, identical to the config schema's. */
export const DEFAULT_L0_POLICY: Required<Pick<L0Policy, 'enabled' | 'maxBreakpoints' | 'ttl' | 'openAiMode' | 'openAiTtl'>> = {
  enabled: true,
  maxBreakpoints: 4,
  ttl: '5m',
  openAiMode: 'implicit',
  openAiTtl: '30m',
}

/** The L1 defaults; disabled, short-lived, bounded. */
export const DEFAULT_L1_POLICY = {
  enabled: false,
  ttlSeconds: 300,
  maxEntries: 1_000,
  maxEntryBytes: 256 * 1_024,
  store: 'memory' as const,
  keySaltVersion: 1,
  streaming: true,
}
