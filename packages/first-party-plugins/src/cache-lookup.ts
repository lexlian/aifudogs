// SPDX-License-Identifier: Apache-2.0
/**
 * The `cacheLookup` phase plugin (D-C1, D-C3, D-C4).
 *
 * What a cache needs before it can decide anything is a stable identity for the
 * prefix: the part of the conversation that repeats across requests. This
 * plugin computes it once per request — with the tool schema inside the stable
 * text, and the tenant namespace inside the hash — and records two facts:
 *
 * - {@link CacheFacts}, the telemetry the usage row and the console read;
 * - {@link CachePlanFacts}, the plan the wire adapters consume when they place
 *   provider cache markers.
 *
 * It is deliberately **fail-open**: a request must not fail because cache
 * bookkeeping did. It owns no cache state — the L1 store belongs to
 * `cache.response`, and the provider's cache belongs to the provider.
 */

import { planPrefix } from '@aifudogs/gateway-cache'
import type { CacheStyle, L0Policy, PrefixPlan } from '@aifudogs/gateway-cache'
import { definePlugin, setCacheFacts, setCachePlan, setCachePlanFacts } from '@aifudogs/gateway-plugin'
import type { CachePlanFacts, GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import { estimateTokens } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'

/**
 * A build-time proof that the plugin's fact shape and the cache package's plan
 * agree. If either grows a field the other does not have, this file stops
 * compiling — which is the only place the two packages can meet.
 */
const planShape: (plan: PrefixPlan) => CachePlanFacts = plan => plan

/** The options the cache-lookup plugin takes. */
export interface CacheLookupOptions {
  /** The plugin name; defaults to `cache.lookup`. */
  readonly name?: string
  /** The L0 policy; omitted means the documented defaults. */
  readonly l0?: L0Policy
  /** The tenant namespace; defaults to the scope's derived namespace. */
  readonly namespace?: (scope: RequestScope) => string
  /**
   * The wire family for a request.
   *
   * The registry knows the provider; this package does not depend on it, so the
   * composition root injects the lookup. The default treats an unknown provider
   * as OpenAI-shaped, which is the gateway's native wire format.
   */
  readonly styleOf?: (request: GatewayRequest, scope: RequestScope) => CacheStyle
  /**
   * The L0 policy the model behind the caller's address declares.
   *
   * Resolved from the **address**, not from `request.route`: this phase runs
   * before `route`, which is what lets a hit short-circuit the provider call.
   * The registry is the composition root's to read, so the facts arrive as a
   * plain policy. A field here overrides the deployment's `cache.l0`; the
   * deployment's `enabled: false` still wins, because a model cannot re-enable
   * a layer the operator turned off.
   */
  readonly policyOf?: (request: GatewayRequest, scope: RequestScope) => L0Policy | undefined
  /**
   * Estimate the tokens in the stable prefix.
   *
   * A pre-flight estimate is all the cache decision needs: a self-counted
   * number is never billed. Defaults to the core CJK-aware
   * `estimateTokens` (the global tokenizer's `heuristic` mode); the composition
   * root injects the configured global tokenizer's counter here.
   */
  readonly estimateTokens?: (stableText: string) => number
}

/**
 * Compute the request's prefix identity and cache plan.
 * @param options - the namespace, style, policy and estimator.
 * @returns the plugin.
 */
export function cacheLookupPlugin(options: CacheLookupOptions = {}): GatewayPlugin {
  const estimate = options.estimateTokens ?? estimateTokens
  return definePlugin({
    name: options.name ?? 'cache.lookup',
    phase: 'cacheLookup',
    onError: 'fail-open',
    apply(_ctx, hooks) {
      hooks.on('cacheLookup', (scope, request) => {
        const namespace = options.namespace?.(scope) ?? scope.cacheNamespace
        // A model's own facts override the deployment default field by field;
        // `enabled` is not a model field, so `cache.l0.enabled: false` wins.
        const policy: L0Policy = { ...(options.l0 ?? {}), ...(options.policyOf?.(request, scope) ?? {}) }
        // A disabled L0 still records the prefix identity — the usage row and
        // the console use it — but asks for no markers.
        const enabled = policy.enabled !== false
        const injectedStyle = options.styleOf?.(request, scope)
        const plan = planPrefix(
          {
            messages: request.messages,
            ...(request.parameters?.tools !== undefined ? { tools: request.parameters.tools } : {}),
          },
          {
            namespace,
            // Only an injected lookup outranks the policy: leaving `style`
            // unset lets `cache.l0.style` and the model's block apply, which a
            // hard-coded 'openai' here used to shadow.
            ...(injectedStyle !== undefined ? { style: injectedStyle } : {}),
            policy: { ...policy, ...(enabled ? {} : { maxBreakpoints: 0 }) },
            countTokens: estimate,
          },
        )
        setCachePlan(request, planShape(plan))
        setCachePlanFacts(scope, planShape(plan))
        setCacheFacts(scope, {
          prefixHash: plan.prefixHash,
          namespace: plan.namespace,
          toolSchemaHash: plan.toolSchemaHash,
          stableChars: plan.stableChars,
          stableTokens: plan.stableTokens,
          eligible: plan.eligible,
          ...(plan.reason !== undefined ? { reason: plan.reason } : {}),
          style: plan.style,
          breakpoints: plan.breakpointCount,
        })
      })
    },
  })
}
