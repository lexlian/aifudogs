// SPDX-License-Identifier: Apache-2.0
/**
 * Provider usage normalization (moved to core by D-BILL-3 so the live
 * provider and HTTP paths can share it).
 *
 * Every provider labels the same token classes differently, and the billing
 * classes must be **disjoint**:
 *
 * | Class | OpenAI | Anthropic | oMLX |
 * |---|---|---|---|
 * | ordinary input | `prompt_tokens − cached` | `input_tokens` | `prompt_tokens − cached` |
 * | cache read | `prompt_tokens_details.cached_tokens` | `cache_read_input_tokens` | same as OpenAI |
 * | cache write | `cache_creation_input_tokens` | `cache_creation_input_tokens` | same as OpenAI |
 * | output | `completion_tokens` | `output_tokens` | `completion_tokens` |
 *
 * Keeping the classes disjoint is the token-class correctness trap: a gateway
 * that folds a cache hit into ordinary input bills it at the full rate.
 *
 * The normalizer validates each provider's key set, so a provider schema
 * change fails the conformance suite instead of silently mis-billing.
 */

import { estimateTokens } from './estimate.ts'
import type { CacheWriteTokens, TokenUsage } from './types.ts'

/** The provider shapes the normalizer understands. */
export type ProviderUsageShape = 'openai' | 'anthropic' | 'omlx' | 'gemini'

/** The disjoint billing classes. */
export interface UsageClasses {
  /** Ordinary (uncached) input tokens. */
  readonly input: number
  /** Prompt tokens read from a cache. */
  readonly cacheRead: number
  /** Prompt tokens written into a cache. */
  readonly cacheWrite: number
  /** The write classes, when the provider reports a lifetime split (D-BILL-3). */
  readonly cacheWriteTtls?: readonly CacheWriteTokens[]
  /** Completion tokens. */
  readonly output: number
  /** Reasoning tokens, when reported separately (already included in output). */
  readonly reasoning: number
  /** The provider's total, when it gives one. */
  readonly total?: number
}

/** The keys a provider's usage block may carry, per shape. */
const KNOWN_KEYS: Record<ProviderUsageShape, ReadonlySet<string>> = {
  openai: new Set([
    'prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_tokens_details', 'completion_tokens_details',
    'input_tokens_details',
    'cache_creation_input_tokens', 'cached_tokens',
    'cache_write_tokens', 'cache_write_tokens_details',
    'input_tokens', 'output_tokens',
  ]),
  anthropic: new Set([
    'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
    'cache_creation', 'output_tokens_details', 'thinking_tokens',
    'total_tokens', 'server_tool_use',
  ]),
  omlx: new Set([
    'prompt_tokens', 'completion_tokens', 'total_tokens',
    'prompt_tokens_details', 'completion_tokens_details',
    'input_tokens', 'output_tokens', 'cached_tokens', 'cache_creation_input_tokens',
    'cache_write_tokens', 'cache_write_tokens_details', 'input_tokens_details',
    'time_to_first_token', 'time_to_first_visible_token', 'total_time',
    'prompt_eval_duration', 'generation_duration',
    'prompt_tokens_per_second', 'generation_tokens_per_second',
  ]),
  gemini: new Set([
    'prompt_token_count', 'candidates_token_count', 'total_token_count',
    'cached_content_token_count', 'total_cached_tokens',
  ]),
}

/**
 * Estimate text tokens with the gateway's deterministic character heuristic.
 *
 * This is a pre-flight estimate, never a billed count. It lives in core
 * so the HTTP layer can put a non-zero estimate on a record whose provider sent
 * no usage block. The estimator itself has one home in `estimate.ts`; this name
 * is kept so the accounting, HTTP and CLI consumers do not break.
 * @param text - the text.
 * @returns the estimated count (at least 1 for non-empty text).
 */
export function estimateTextTokens(text: string): number {
  return estimateTokens(text)
}

/** The result of a schema check. */
export interface UsageShapeReport {
  /** Whether every key is known. */
  readonly ok: boolean
  /** The keys outside the provider's known set. */
  readonly unknown: readonly string[]
}

/**
 * Check a provider usage block against its known key set.
 * @param shape - the provider shape.
 * @param raw - the usage block.
 * @returns the schema report.
 */
export function validateUsageShape(shape: ProviderUsageShape, raw: Record<string, unknown>): UsageShapeReport {
  const known = KNOWN_KEYS[shape]
  const unknown = Object.keys(raw).filter(key => !known.has(key))
  return { ok: unknown.length === 0, unknown }
}

/** Read a finite number, or `undefined`. */
function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** A nested detail object. */
function details(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

/** The provider's declared total; the sum when it is absent. */
function totalOf(raw: Record<string, unknown>, classes: Omit<UsageClasses, 'total'>): number {
  return number(raw.total_tokens)
    ?? classes.input + classes.cacheRead + classes.cacheWrite + classes.output
}

/**
 * Normalize a provider usage block into disjoint billing classes.
 * @param shape - the provider shape.
 * @param raw - the provider's usage object.
 * @returns the disjoint classes.
 */
export function normalizeUsage(shape: ProviderUsageShape, raw: Record<string, unknown>): UsageClasses {
  if (shape === 'anthropic') {
    const cacheWrite = number(raw.cache_creation_input_tokens) ?? 0
    const creation = details(raw.cache_creation)
    const fiveMinute = number(creation?.ephemeral_5m_input_tokens) ?? 0
    const oneHour = number(creation?.ephemeral_1h_input_tokens) ?? 0
    const classes = {
      input: number(raw.input_tokens) ?? 0,
      cacheRead: number(raw.cache_read_input_tokens) ?? 0,
      cacheWrite,
      ...(fiveMinute + oneHour > 0
        ? {
          cacheWriteTtls: [
            ...(fiveMinute > 0 ? [{ ttl: '5m' as const, tokens: fiveMinute }] : []),
            ...(oneHour > 0 ? [{ ttl: '1h' as const, tokens: oneHour }] : []),
          ],
        }
        : cacheWrite > 0
          ? { cacheWriteTtls: [{ ttl: '5m' as const, tokens: cacheWrite }] }
          : {}),
      output: number(raw.output_tokens) ?? 0,
      reasoning: number(details(raw.output_tokens_details)?.thinking_tokens)
        ?? number(raw.thinking_tokens)
        ?? 0,
    }
    return { ...classes, total: totalOf(raw, classes) }
  }

  if (shape === 'gemini') {
    const prompt = number(raw.prompt_token_count) ?? 0
    const cached = number(raw.total_cached_tokens) ?? number(raw.cached_content_token_count) ?? 0
    const classes = {
      input: Math.max(0, prompt - cached),
      cacheRead: cached,
      cacheWrite: 0,
      output: number(raw.candidates_token_count) ?? 0,
      reasoning: 0,
    }
    return { ...classes, total: number(raw.total_token_count) ?? totalOf(raw, classes) }
  }

  const prompt = number(raw.prompt_tokens) ?? number(raw.input_tokens) ?? 0
  const promptDetails = details(raw.prompt_tokens_details) ?? details(raw.input_tokens_details)
  const cached = number(promptDetails?.cached_tokens)
    ?? number(raw.cached_tokens)
    ?? 0
  const cacheWrite = number(raw.cache_write_tokens)
    ?? number(promptDetails?.cache_write_tokens)
    ?? number(raw.cache_creation_input_tokens)
    ?? 0
  const writeDetails = details(promptDetails?.cache_write_tokens_details)
    ?? details(raw.cache_write_tokens_details)
  const thirtyMinute = number(writeDetails?.ttl_30m_tokens) ?? 0
  const twelveHour = number(writeDetails?.ttl_12h_tokens) ?? 0
  const output = number(raw.completion_tokens) ?? number(raw.output_tokens) ?? 0
  const reasoning = number(details(raw.completion_tokens_details)?.reasoning_tokens) ?? 0
  const classes = {
    // OpenAI's `prompt_tokens` includes the cached and written prefix; subtract
    // both so the classes do not double count (the token-class correctness trap).
    input: Math.max(0, prompt - cached - cacheWrite),
    cacheRead: cached,
    cacheWrite,
    ...(thirtyMinute + twelveHour > 0
      ? {
        cacheWriteTtls: [
          ...(thirtyMinute > 0 ? [{ ttl: '30m' as const, tokens: thirtyMinute }] : []),
          ...(twelveHour > 0 ? [{ ttl: '12h' as const, tokens: twelveHour }] : []),
        ],
      }
      : cacheWrite > 0
        ? { cacheWriteTtls: [{ ttl: '30m' as const, tokens: cacheWrite }] }
        : {}),
    output,
    reasoning,
  }
  return { ...classes, total: totalOf(raw, classes) }
}

/**
 * Convert the canonical `TokenUsage` (cached folded into input) into classes.
 * @param usage - the canonical usage.
 * @returns the disjoint classes.
 */
export function classesFromCanonical(usage: TokenUsage): UsageClasses {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const cacheWriteTtls = usage.cacheWriteTtls !== undefined && usage.cacheWriteTtls.length > 0
    ? usage.cacheWriteTtls
    : cacheWrite > 0
      ? [{ ttl: 'none' as const, tokens: cacheWrite }]
      : undefined
  const classes = {
    input: Math.max(0, usage.inputTokens - cacheRead - cacheWrite),
    cacheRead,
    cacheWrite,
    ...(cacheWriteTtls !== undefined ? { cacheWriteTtls } : {}),
    output: usage.outputTokens,
    reasoning: usage.reasoningTokens ?? 0,
  }
  return {
    ...classes,
    total: usage.totalTokens ?? classes.input + classes.cacheRead + classes.cacheWrite + classes.output,
  }
}

/**
 * Convert classes back to the canonical shape.
 * @param classes - the disjoint classes.
 * @returns the canonical usage.
 */
export function canonicalFromClasses(classes: UsageClasses): TokenUsage {
  return {
    inputTokens: classes.input + classes.cacheRead + classes.cacheWrite,
    outputTokens: classes.output,
    ...(classes.total !== undefined ? { totalTokens: classes.total } : {}),
    ...(classes.cacheRead > 0 ? { cacheReadTokens: classes.cacheRead } : {}),
    ...(classes.cacheWrite > 0 ? { cacheWriteTokens: classes.cacheWrite } : {}),
    ...(classes.cacheWriteTtls !== undefined && classes.cacheWriteTtls.length > 0
      ? { cacheWriteTtls: classes.cacheWriteTtls }
      : {}),
    ...(classes.reasoning > 0 ? { reasoningTokens: classes.reasoning } : {}),
  }
}
