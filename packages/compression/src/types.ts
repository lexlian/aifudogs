// SPDX-License-Identifier: Apache-2.0
/**
 * The compression contract (D-C05-8, D-C05-9).
 *
 * Stage 1 is **deterministic**: no model, no network, no worker thread. The
 * profile is a deployment fact, and the result is the request fact the ledger
 * and the console read. Stage 2 (LLMLingua-2) is deferred, so its stage names
 * exist in the type only to make an unsupported configuration fail loudly
 * rather than silently fall back to stage 1.
 */

import type { ChatMessage } from '@aifudogs/gateway-core'

/** The compression stage a profile names. */
export type CompressionStage = 'off' | 'extractive' | 'learned' | 'abstractive' | 'safety-aware'

/**
 * Whether the compressor runs before or after the cache prefix hash.
 *
 * Stage 1 only supports `before-prefix-hash`: the `compress` phase runs before
 * `cacheLookup`, and `after-prefix-hash` has no second code path yet.
 */
export type CompressionOrder = 'before-prefix-hash' | 'after-prefix-hash'

/** The content type the deterministic router detected. */
export type CompressionContentType = 'json' | 'log' | 'text' | 'code' | 'none'

/**
 * Why a compression pass did not apply or was degraded.
 *
 * A closed union: the producer's five literals are the whole taxonomy, so a
 * typo in `compress.ts` is a compile error rather than a new ledger value.
 * Facts and the ledger keep `reason?: string` for wire compatibility; a
 * source-scan test pins this union against the producer and the documented
 * taxonomy.
 */
export type CompressionReason = 'stage-off' | 'no-live-zone' | 'below-min-tokens' | 'no-savings' | 'below-min-savings'

/**
 * A compression profile (D-C05-8, D-C05-9).
 *
 * `rate`, `order`, and `sharedCacheEligible` are part of the published
 * contract. Stage 1 enforces the values it can enforce and refuses the rest at
 * construction, so a deployment cannot believe it configured a capability that
 * is not built.
 */
export interface CompressionProfile {
  /** A stable profile id, recorded so a cache entry or ledger row can name it. */
  readonly id: string
  /** The stage to apply. Stage 1 implements `off` and `extractive`. */
  readonly stage: CompressionStage
  /**
   * The target fraction of tokens to keep (`0.5` = keep 50%).
   *
   * Advisory in stage 1: the deterministic pass cannot promise a ratio on
   * arbitrary text. It is recorded and validated, and stage 2 uses it as the
   * LLMLingua budget. `minSavings` is the enforced floor.
   */
  readonly rate: number
  /** Minimum live-zone tokens below which compression is not attempted. */
  readonly minTokens: number
  /** Whether the compressor runs before or after the cache prefix hash. */
  readonly order: CompressionOrder
  /** Whether this profile is eligible for shared-cache insertion. Not implemented. */
  readonly sharedCacheEligible: boolean
  /**
   * Compress only the last user/tool message, never the system prompt, tool
   * definitions, or older turns (D-C05-9).
   */
  readonly liveZoneOnly: boolean
  /** Items or lines kept at each end of a structured payload. */
  readonly keepHead: number
  readonly keepTail: number
  /** The minimum fractional saving before a rewrite is applied. */
  readonly minSavings: number
  /** The upper bound on error/signal items or lines kept. */
  readonly maxSignalItems: number
}

/** What one request's compression pass did. */
export interface CompressionResult {
  /** Whether the request was rewritten. */
  readonly applied: boolean
  /** The stage that ran (or the configured stage when it did not). */
  readonly stage: CompressionStage
  /** The live-zone token estimate before the pass. */
  readonly tokensBefore: number
  /** The live-zone token estimate after the pass; equal to before when not applied. */
  readonly tokensAfter: number
  /**
   * The fraction of instruction markers retained (1 = all).
   *
   * A heuristic over the live zone only: system prompts are never touched, so
   * a drop here means a duplicate or elided live-zone line carried an
   * instruction word.
   */
  readonly instructionSurvival?: number
  /** True when the compressor could not run and the request passed through unchanged. */
  readonly degraded?: boolean
  /** A stable reason when the pass did not apply or was degraded. */
  readonly reason?: CompressionReason
  /** The content type the router selected, when a pass ran. */
  readonly contentType?: CompressionContentType
}

/** Options for {@link compressMessages}. */
export interface CompressOptions {
  /** The profile to apply. */
  readonly profile: CompressionProfile
  /** The token estimator; defaults to four characters per token. */
  readonly countTokens?: (text: string) => number
}

/** The messages and the fact record returned by a pass. */
export interface CompressedMessages {
  readonly messages: readonly ChatMessage[]
  readonly result: CompressionResult
}
