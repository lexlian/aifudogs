// SPDX-License-Identifier: Apache-2.0
/**
 * The default plugin set.
 *
 * One function assembles the request path, so a deployment cannot ship some of
 * the guarantees and forget the rest. The ordering below is the phase table's,
 * and the runtime re-derives it from the invariant graph anyway; what this list
 * decides is **which** contributions exist.
 *
 * ```text
 *   admit()  ── identity.*            (auth)        assigns the principal
 *      │
 *   run()    ── policy.bundle         (authorize)   deny ⇒ 403, before any budget
 *              guardrail.layer-1     (egressGuard) the Layer-1 scan of what leaves
 *              budget.*              (budget)      reserves per node and tag
 *              compression.extractive (compress)     C1 stage 1, live zone only
 *              cache.lookup          (cacheLookup) prefix identity and eligibility
 *              route.registry        (route)       model ⇒ { provider, upstream }
 *              cache.response        (route, +10) the L1 hit check (D-C7)
 *              guardrail.layer-1     (streamChunk) the sliding-window inspector
 *              guardrail.tool-calls  (streamChunk) reassembly + the same rules (D-C06-9)
 *              pricing.rate-card     (complete)    the priced usage
 *              audit.chain           (audit)       the hash-chained record
 * ```
 *
 * `egressGuard` runs before `budget` so a blocked request reserves nothing and
 * spends no CPU on compression or cache keying.
 *
 * The identity plugins are **required** and there is no anonymous default: a
 * set with no identity plugin would accept every request, which is the one
 * outcome an enterprise gateway must never produce by accident (D31).
 */

import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import { DATA_CLASS_KEY } from '@aifudogs/gateway-plugin'
import type { ModelRegistry } from '@aifudogs/gateway-registry'
import type { CacheStore } from '@aifudogs/gateway-cache'
import { cacheLookupPlugin } from './cache-lookup.ts'
import type { CacheLookupOptions } from './cache-lookup.ts'
import { compressionPlugin } from './compression.ts'
import type { CompressionPluginOptions } from './compression.ts'
import { cacheResponsePlugin } from './cache-response.ts'
import type { CacheResponseOptions } from './cache-response.ts'
import { policyPlugin } from './policy.ts'
import type { Authorizer } from './policy.ts'
import { auditPlugin } from './audit.ts'
import { budgetPlugin } from './budget.ts'
import type { BudgetPluginOptions } from './budget.ts'
import type { AuditPluginOptions } from './audit.ts'
import { pricingPlugin } from './pricing.ts'
import type { PricingPluginOptions } from './pricing.ts'
import { routePlugin } from './route.ts'
import { toolCallInspector } from './tool-call.ts'
import type { ToolCallInspectorOptions } from './tool-call.ts'
import { guardrailPlugin } from '@aifudogs/gateway-guardrail'
import type { GuardrailPluginOptions } from '@aifudogs/gateway-guardrail'

/** The options the default set is assembled from. */
export interface FirstPartyPluginOptions {
  /**
   * The identity plugins that admit a request.
   *
   * At least one is required. The composition root chooses the family — a
   * local identity file, a federated verifier, a plaintext development key —
   * and this function refuses to build a set without one.
   */
  readonly identity: readonly GatewayPlugin[]
  /** The registry the route phase resolves against. */
  readonly registry: ModelRegistry
  /**
   * The policy authorizer, when a bundle is configured.
   *
   * Absent means no compiled bundle narrows the request. The entitlement check
   * is still registered and still enforced: data-plane authority is the key's
   * entitlement, not a policy bundle, so an unpoliced deployment is not an
   * unentitled one.
   */
  readonly authorize?: Authorizer
  /**
   * The C1 stage-1 compressor, or `false` to serve without one.
   *
   * Absent means the deployment did not enable compression; the `compress`
   * phase then has no producer for this process. When the config section is
   * present, the composition root passes its profile here.
   */
  readonly compression?: CompressionPluginOptions | false
  /** The cache-lookup options, or `false` to omit the phase's producer. */
  readonly cacheLookup?: CacheLookupOptions | false
  /**
   * The L1 response cache (D-C5).
   *
   * Absent, `false`, or a set without a store means the deployment serves
   * without one; the phase's absence is visible in the plugin inventory rather
   * than a plugin that contributes nothing.
   */
  readonly cacheL1?: (Omit<CacheResponseOptions, 'name'> & { readonly store: CacheStore }) | false
  /**
   * The Layer-1 content guardrail, or `false` to serve without one.
   *
   * Absent means a guardrail in `monitor` mode is registered: the egress of a
   * request is always evaluated, so the console's guardrail panel reports a
   * real decision count rather than a hollow gate. The mode is
   * resolved per (tenant, category); see `guardrailConfig()`.
   */
  readonly guardrail?: GuardrailPluginOptions | false
  /** The tool-call inspector options, or `false` to omit the inspector. */
  readonly toolCalls?: ToolCallInspectorOptions | false
  /** The pricing options, or `false` to leave requests unpriced. */
  readonly pricing?: PricingPluginOptions | false
  /** The audit producer, or `false` to serve without a chain. */
  readonly audit?: AuditPluginOptions | false
  /** The budget enforcement, or `false` to serve without limits. */
  readonly budget?: BudgetPluginOptions | false
  /**
   * Residency pinning from the request's data class.
   *
   * Maps a data class (`public`, `confidential`, `restricted`) to the region a
   * request carrying it must be served from, e.g. `{ restricted: 'cn' }`. When
   * present, the `route` phase filters targets by the region mapped from the
   * class the guardrail recorded in the `request` phase; an unmapped class
   * leaves the route unconstrained. Absent means residency follows the
   * principal's own `dataRegion`, as it does without this option.
   */
  readonly residency?: Readonly<Record<string, string>>
}

/**
 * Assemble the default first-party set.
 * @param options - the deployment's choices.
 * @returns the plugins, in the order the phase table runs them.
 * @throws {Error} when no identity plugin is supplied.
 */
export function firstPartyPlugins(options: FirstPartyPluginOptions): readonly GatewayPlugin[] {
  if (options.identity.length === 0) {
    throw new Error(
      'aifudogs: the first-party plugin set needs at least one identity plugin — '
      + 'the gateway has no anonymous mode (D31)',
    )
  }
  const plugins: GatewayPlugin[] = [
    ...options.identity,
    policyPlugin({
      registry: options.registry,
      ...(options.authorize !== undefined ? { authorize: options.authorize } : {}),
    }),
    ...(options.budget === undefined || options.budget === false ? [] : [budgetPlugin(options.budget)]),
    ...(options.compression === undefined || options.compression === false ? [] : [compressionPlugin(options.compression)]),
    ...(options.cacheLookup === false ? [] : [cacheLookupPlugin(options.cacheLookup ?? {})]),
    routePlugin({
      registry: options.registry,
      // D74: the data class the guardrail classified in `request` pins the
      // region. An unclassified request keeps the principal's own region.
      ...(options.residency === undefined
        ? {}
        : {
          region: (scope: RequestScope) => {
            const cls = scope.getData(DATA_CLASS_KEY) as string | undefined
            return cls === undefined ? undefined : options.residency?.[cls]
          },
        }),
    }),
    ...(options.cacheL1 === undefined || options.cacheL1 === false
      ? []
      : [cacheResponsePlugin({ ...options.cacheL1, store: options.cacheL1.store })]),
    ...(options.guardrail === false ? [] : [guardrailPlugin(options.guardrail ?? {})]),
    ...(options.toolCalls === false ? [] : [toolCallInspector(options.toolCalls ?? {})]),
    ...(options.pricing === undefined || options.pricing === false ? [] : [pricingPlugin(options.pricing)]),
    ...(options.audit === undefined || options.audit === false ? [] : [auditPlugin(options.audit)]),
  ]
  return plugins
}
