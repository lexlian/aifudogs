// SPDX-License-Identifier: Apache-2.0
/**
 * The provider-agnostic cache plan (D-C1, D-C3, D-C4).
 *
 * The two provider surfaces cache the same thing — the stable prefix of a
 * prompt — but name it differently: Anthropic wants `cache_control` markers on
 * content blocks, OpenAI wants a `prompt_cache_key` for routing plus an
 * optional explicit mode. Everything before that difference is identical, and
 * this module is that common part:
 *
 * - the stable/variable split, with the tool schema inside the stable text;
 * - the namespace-scoped prefix hash (D-C3);
 * - the provider's minimum and increment;
 * - where the breakpoints belong, in the order the providers number them.
 *
 * A wire adapter ({@link applyAnthropicBreakpoints}, `applyOpenAiCacheFields`)
 * consumes a plan and touches exactly one body shape. A plan is computed once
 * per request and never per hook: computing it twice invites two answers.
 */

import { createHash } from 'node:crypto'
import { DEFAULT_L0_POLICY, DEFAULT_MIN_PREFIX_TOKENS, estimateTokens } from '@aifudogs/gateway-core'
import type { CacheStyle, ChatMessage, L0Policy, OpenAiCacheMode, OpenAiTtl } from '@aifudogs/gateway-core'
import { canonicalJson, canonicalValue, prefixHashFor } from './canonical.ts'
import { segmentPrefix } from './prefix.ts'

// The base grammar and defaults live in core. Re-exporting here keeps
// every deep import of `./plan.ts` (including the wire adapters) unchanged.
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

/**
 * The resolved OpenAI cache fields, handed to the wire adapter once.
 *
 * `prompt_cache_options.ttl` is the minimum lifetime for **every** implicit
 * and explicit breakpoint, and `implicit` is the provider's default mode — so
 * the mode and TTL must reach the wire in both modes, not only when the
 * gateway is asked to place explicit markers.
 */
export interface OpenAiCacheConfig {
  readonly mode: OpenAiCacheMode
  readonly ttl: OpenAiTtl
  readonly supportsOptions: boolean
}

/**
 * Resolve the OpenAI fields once from the policy and the model's capability.
 *
 * The capability is a separate input: a deployment may declare a TTL for a
 * model that does not understand `prompt_cache_options`, in which case no
 * option is emitted rather than a field the provider ignores.
 * @param policy - the L0 policy carrying the declared mode and TTL.
 * @param capability - whether the model advertises `prompt_cache_options` support.
 * @returns the complete config the adapter consumes without further defaults.
 */
export function resolveOpenAiCache(
  policy: Pick<L0Policy, 'openAiMode' | 'openAiTtl'>,
  capability: boolean,
): OpenAiCacheConfig {
  return resolveOpenAiFields({
    mode: policy.openAiMode,
    ttl: policy.openAiTtl,
  }, capability)
}

/**
 * The field-level form of the same resolution, for a caller that already holds
 * the wire field names. This is the single home of the mode/TTL defaults; both
 * the policy resolver and the wire adapter delegate here.
 */
export function resolveOpenAiFields(
  fields: { readonly mode?: OpenAiCacheMode | undefined; readonly ttl?: OpenAiTtl | undefined },
  capability: boolean,
): OpenAiCacheConfig {
  return {
    mode: fields.mode ?? DEFAULT_L0_POLICY.openAiMode,
    ttl: fields.ttl ?? DEFAULT_L0_POLICY.openAiTtl,
    supportsOptions: capability,
  }
}

/** The prefix input, in the shape the caller will apply the plan to. */
export interface PrefixInput {
  /** The system prompt, when the wire carries it outside the messages. */
  readonly system?: string
  /** The tool definitions, as the provider will see them. */
  readonly tools?: readonly unknown[]
  /** The conversation, without the external system prompt. */
  readonly messages: readonly ChatMessage[]
}

/** Where the provider should be told to cache. */
export interface BreakpointTargets {
  /** Whether the external system prompt is a cacheable boundary. */
  readonly system: boolean
  /** The index of the last tool definition. */
  readonly toolIndex?: number
  /** The index of the last message that repeats across requests. */
  readonly lastStableMessageIndex?: number
}

/** One request's cache plan. */
export interface PrefixPlan {
  /** The tenant namespace the plan is bound to. */
  readonly namespace: string
  /** The namespace-scoped hash of the stable prefix (D-C3). */
  readonly prefixHash: string
  /** The hash of the tool schema alone, which the prefix hash now covers. */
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
  readonly style: CacheStyle
  /** The positions the adapter may mark, in provider order. */
  readonly targets: BreakpointTargets
  /** How many markers the plan asks for, after the budget is applied. */
  readonly breakpointCount: number
}

/** The options a plan is computed under. */
export interface PlanOptions {
  /** The tenant namespace, from `scope.cacheNamespace`. */
  readonly namespace: string
  /** The wire family; defaults to the policy's, then `openai`. */
  readonly style?: CacheStyle
  /** The L0 policy. */
  readonly policy?: L0Policy
  /** The token counter; defaults to the core CJK-aware `estimateTokens`. */
  readonly countTokens?: (text: string) => number
}

/**
 * The family a provider caches with.
 *
 * The gateway's native path speaks the OpenAI shape, so an unknown provider is
 * `openai`: that is the shape its adapter will send. `none` is reserved for a
 * provider the deployment knows cannot cache, and is never guessed.
 * @param provider - the provider family name from the registry.
 * @returns the cache style.
 */
export function cacheStyleFor(provider: string): CacheStyle {
  const family = provider.trim().toLowerCase()
  if (family.startsWith('anthropic') || family.startsWith('claude')) return 'anthropic'
  if (family === 'none') return 'none'
  return 'openai'
}

/** The provider family's default minimum. */
function defaultMinimum(style: CacheStyle): number {
  if (style === 'none') return Number.POSITIVE_INFINITY
  // Both families require the core default today; Anthropic's is
  // model-dependent and a deployment overrides it through `minPrefixTokens`.
  return DEFAULT_MIN_PREFIX_TOKENS
}

/**
 * The single below-minimum reason string.
 *
 * {@link minPrefixVerdict} and the `min-prefix` formatting adapter both render
 * this string, so the two surfaces cannot drift in wording.
 * @param tokens - the stable prefix size.
 * @param minimum - the provider minimum.
 * @returns the operator-facing reason.
 */
export function belowMinimumReason(tokens: number, minimum: number): string {
  return `the stable prefix is ${tokens} tokens, below the ${minimum}-token cache minimum; a breakpoint will not help`
}

/**
 * The below-minimum verdict, owned by the plan.
 * @param tokens - the stable prefix size.
 * @param minimum - the provider minimum.
 * @returns cacheability and the reason when the prefix is below the minimum.
 */
export function minPrefixVerdict(tokens: number, minimum: number): { readonly cacheable: boolean; readonly reason?: string } {
  return tokens < minimum
    ? { cacheable: false, reason: belowMinimumReason(tokens, minimum) }
    : { cacheable: true }
}

/** The provider family's cacheable-region granularity. */
function defaultIncrement(style: CacheStyle): number {
  return style === 'openai' ? 128 : 1
}

/** The sha256 of a canonical value. */
function hashOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Compute a request's cache plan.
 * @param input - the system prompt, tools and conversation.
 * @param options - the namespace, style and policy.
 * @returns the plan the wire adapters consume.
 */
export function planPrefix(input: PrefixInput, options: PlanOptions): PrefixPlan {
  if (options.namespace.length === 0) throw new Error('a cache plan needs a namespace')
  const policy = options.policy ?? {}
  const style = options.style ?? policy.style ?? 'openai'
  const count = options.countTokens ?? estimateTokens
  const canonicalTools = input.tools === undefined ? undefined : canonicalValue(input.tools)
  const segmentation = segmentPrefix(input.messages, {
    ...(input.system !== undefined && input.system.length > 0 ? { system: input.system } : {}),
    ...(canonicalTools !== undefined ? { tools: canonicalTools } : {}),
  })
  const stableText = segmentation.stableText
  const stableTokens = count(stableText)
  const minimum = policy.minPrefixTokens ?? defaultMinimum(style)
  const increment = policy.increment ?? defaultIncrement(style)
  if (!Number.isInteger(increment) || increment <= 0) {
    throw new Error(`a cache increment must be a positive integer, got ${String(increment)}`)
  }
  const toolSchemaHash = input.tools === undefined ? hashOf('') : hashOf(canonicalJson(input.tools))

  const stableCount = segmentation.stableMessages.length
  // A system prompt can arrive either as a wire-specific `system` field
  // (Anthropic) or as leading system messages on the canonical request (the
  // Messages codec and Chat Completions). One plan must see both, or the
  // markers placed on one route differ from the facts recorded on the other.
  const hasSystem = (input.system !== undefined && input.system.length > 0)
    || input.messages.some(message => message.role === 'system')
  const toolIndex = input.tools !== undefined && input.tools.length > 0 ? input.tools.length - 1 : undefined
  // The providers number the prefix in this order: tools, system, messages. A
  // family with no cache mechanism gets no positions at all, not a plan whose
  // adapters each have to remember to skip.
  const ordered: Array<'tools' | 'system' | 'history'> = []
  if (style !== 'none') {
    if (toolIndex !== undefined) ordered.push('tools')
    if (hasSystem) ordered.push('system')
    if (stableCount > 0) ordered.push('history')
  }

  const maxBreakpoints = Math.max(0, policy.maxBreakpoints ?? DEFAULT_L0_POLICY.maxBreakpoints)
  const chosen = ordered.slice(0, maxBreakpoints)
  const targets: BreakpointTargets = {
    system: chosen.includes('system'),
    ...(chosen.includes('tools') && toolIndex !== undefined ? { toolIndex } : {}),
    ...(chosen.includes('history') ? { lastStableMessageIndex: stableCount - 1 } : {}),
  }
  const breakpointCount = chosen.length

  // A zero-token prefix is not cacheable at any minimum: `minPrefixTokens: 0`
  // must not turn "there is no stable region" into a marker the provider
  // ignores. The three reasons below are the three operator actions: turn the
  // family on, add a stable region, or grow it.
  const eligible = style !== 'none' && stableTokens > 0 && stableTokens >= minimum
  const plan: PrefixPlan = {
    namespace: options.namespace,
    prefixHash: prefixHashFor(options.namespace, stableText),
    toolSchemaHash,
    stableText,
    stableChars: stableText.length,
    stableTokens,
    minimum,
    increment,
    eligible,
    style,
    targets,
    breakpointCount,
  }
  if (eligible) return plan
  const reason = style === 'none'
    ? 'the provider family has no cacheable prefix mechanism'
    : stableTokens === 0
      ? 'no stable prefix: the conversation has no system prompt, no tool schema and no history before the last user message'
      : belowMinimumReason(stableTokens, minimum)
  return { ...plan, reason }
}

/**
 * Round a token count down to the provider's cacheable region.
 *
 * This is the one invalid-increment policy: a non-positive increment is
 * coerced to a floor of one, so rounding stays defined. A *plan* separately
 * refuses a non-positive increment at plan time; neither rule is restated in
 * the `min-prefix` adapter.
 * @internal — the shipped path reaches this through the `min-prefix` adapter;
 * direct callers are the tests in `cache/tests/{cache,identity-edge,min-prefix-verdict}.spec.ts`.
 * @param tokens - the prefix size.
 * @param plan - the plan that carries the increment.
 * @returns the cacheable token count.
 */
export function cacheableTokens(tokens: number, plan: Pick<PrefixPlan, 'increment'>): number {
  const increment = Math.max(1, plan.increment)
  return Math.floor(Math.max(0, tokens) / increment) * increment
}
