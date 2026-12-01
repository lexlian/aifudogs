// SPDX-License-Identifier: Apache-2.0
/**
 * The one cache-policy resolver.
 *
 * The deployment DTO and the registry model block are both *partial* policies.
 * Defaults live in core's base types; this module applies them exactly once and
 * merges the two partials in the documented order: the model's fields override
 * `cache.l0` field by field, but the deployment's `enabled: false` still wins
 * because a model cannot re-enable a layer the operator turned off
 * (`04-cache.md`).
 *
 * The composition root builds one resolved policy and hands the same objects to
 * the plugins and the handler; no consumer re-defaults a field.
 */

import { DEFAULT_L0_POLICY, DEFAULT_L1_POLICY } from '@aifudogs/gateway-core'
import type { GatewayRequest, L0Policy, L1Policy, StreamChunk } from '@aifudogs/gateway-core'

/** The deployment's cache section, structurally (the CLI DTO satisfies it). */
export interface CachePolicyConfig {
  readonly cache?: {
    readonly exposePlanHeader?: boolean
    readonly l0?: L0Policy
    readonly l1?: L1Policy
  }
}

/** L0 with every declared default filled in. */
export type ResolvedL0Policy = L0Policy & Required<Pick<L0Policy, 'enabled' | 'maxBreakpoints' | 'ttl' | 'openAiMode' | 'openAiTtl'>>

/** L1 with every declared default filled in. */
export type ResolvedL1Policy = Required<L1Policy>

/** The single policy every cache consumer receives. */
export interface ResolvedCachePolicy {
  /** Whether the chat route reports the plan in `X-Gateway-Cache-Plan`. */
  readonly exposePlanHeader: boolean
  /** The resolved L0 policy. */
  readonly l0: ResolvedL0Policy
  /** The resolved L1 policy. */
  readonly l1: ResolvedL1Policy
}

/**
 * Apply the cache defaults once and merge the deployment and model blocks.
 * @param config - the deployment config (only its `cache` section is read).
 * @param modelBlock - the registry model's L0 facts, if the request has one.
 * @returns the resolved policy; never a partial carrying a hidden default.
 */
export function resolveCachePolicy(config: CachePolicyConfig, modelBlock?: L0Policy): ResolvedCachePolicy {
  const declared = config.cache ?? {}
  const deployment = declared.l0 ?? {}
  // `enabled` is not a model field. Drop it even if a caller supplies one, so
  // an operator's `enabled: false` cannot be undone by a registry entry.
  const { enabled: _modelEnabled, ...modelFields } = modelBlock ?? {}
  void _modelEnabled
  const l0: ResolvedL0Policy = {
    ...DEFAULT_L0_POLICY,
    ...deployment,
    ...modelFields,
    enabled: deployment.enabled ?? DEFAULT_L0_POLICY.enabled,
  }
  const l1: ResolvedL1Policy = { ...DEFAULT_L1_POLICY, ...(declared.l1 ?? {}) }
  return {
    exposePlanHeader: declared.exposePlanHeader ?? true,
    l0,
    l1,
  }
}

/** When the one cacheability predicate is evaluated. */
export type CacheabilityPhase = 'lookup' | 'write'

/**
 * The facts a cacheability decision may read.
 *
 * Both phases read the same rule table; the phase names which facts exist yet.
 * `lookup` runs after routing but before upstream, so only the request's own
 * "never cache" rules can be decided. `write` runs after the response and also
 * sees the collected chunks, the measured size and the guardrail verdict.
 */
export interface CacheabilityContext {
  /** The resolved L1 policy; `write` needs it, `lookup` need not carry it. */
  readonly l1?: L1Policy | undefined
  /** Whether a guardrail terminated the response. */
  readonly guardrailBlocked?: boolean | undefined
  /** The collected response (write only). */
  readonly chunks?: readonly StreamChunk[] | undefined
  /** The measured response size (write only). */
  readonly bytes?: number | undefined
  /** Whether the client asked for a stream (write only). */
  readonly streamed?: boolean | undefined
  /** Whether the collector stopped at its bound (write only). */
  readonly overflow?: boolean | undefined
  /** The key the lookup produced; an empty key refuses the write. */
  readonly key?: string | undefined
}

/**
 * The request-level never-cache rules — the one home of the D-C5 list.
 * @param request - the canonical request.
 * @param guardrailBlocked - whether a guardrail terminated the response.
 * @returns the specific reason, or `undefined`.
 */
function requestRuleReason(request: GatewayRequest, guardrailBlocked: boolean): string | undefined {
  if ((request.action ?? 'chat:complete') !== 'chat:complete') return 'the action is not a chat completion'
  if (request.parameters?.tools !== undefined && request.parameters.tools.length > 0) {
    return 'the request carries tool definitions'
  }
  if (request.parameters?.toolChoice !== undefined) return 'the request carries a tool choice'
  const temperature = request.parameters?.temperature
  if (temperature !== undefined && temperature > 0) return 'the sampling temperature is above zero'
  if (guardrailBlocked) return 'a guardrail terminated the request'
  return undefined
}

/**
 * The single cacheability predicate.
 *
 * `lookup` and `write` are two views of one rule table: a lookup bypass and a
 * write refusal can never disagree about whether a request is cacheable. The
 * rule that says "this request must never be cached" is decided here once, and
 * the plugins, the store's write path and single-flight publish all read it.
 * @param request - the canonical request.
 * @param ctx - the facts available at this phase.
 * @param phase - `lookup` for the hit check, `write` for the store decision.
 * @returns the reason it must not be cached, or `undefined` when it may.
 */
export function isCacheable(
  request: GatewayRequest,
  ctx: CacheabilityContext = {},
  phase: CacheabilityPhase = 'lookup',
): string | undefined {
  const guardrailBlocked = ctx.guardrailBlocked === true
  if (phase === 'lookup') return requestRuleReason(request, guardrailBlocked)

  const l1 = ctx.l1 ?? {}
  if (l1.enabled !== true) return 'L1 is disabled'
  if (ctx.streamed === true && l1.streaming === false) return 'streaming is disabled'
  if (requestRuleReason(request, guardrailBlocked) !== undefined) return 'the request is not cacheable'
  if (request.route === undefined) return 'no route resolved'
  if (ctx.key !== undefined && ctx.key.length === 0) return 'no cache key was resolved'
  if (ctx.overflow === true) return 'the response overflowed the collector'
  const terminal = [...(ctx.chunks ?? [])].reverse().find(chunk => chunk.type === 'finish')
  if (terminal === undefined || terminal.reason !== 'stop' && terminal.reason !== 'length') {
    return 'the response did not finish normally'
  }
  const maxBytes = Math.max(1, l1.maxEntryBytes ?? DEFAULT_L1_POLICY.maxEntryBytes)
  if ((ctx.bytes ?? 0) > maxBytes) return 'the response is larger than the policy bound'
  return undefined
}
