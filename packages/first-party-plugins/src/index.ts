// SPDX-License-Identifier: Apache-2.0
/**
 * `@aifudogs/gateway-first-party-plugins` — the first-party plugin set.
 *
 * The request path is composed from these plugins rather than called from the
 * HTTP handler, so every capability has a declared phase, a
 * priority, and a failure policy, and the access log's per-phase rows are real.
 *
 * | Concern | Phase | Module |
 * |---|---|---|
 * | Identity — plaintext development keys (D31) | `auth` | {@link identity.ts} |
 * | Identity — any resolver, and the local identity file | `auth` | {@link identity.ts} |
 * | Authorization — the key's entitlement, then the compiled policy bundle | `authorize` | {@link policy.ts} |
 * | Routing — the registry's tenant-visible model | `route` | {@link route.ts} |
 * | The provider call — the dispatch thunk (D68) | `upstream` | {@link route.ts} |
 * | Cache prefix identity and eligibility | `cacheLookup` | {@link cache-lookup.ts} |
 * | C1 stage-1 prompt compression | `compress` | {@link compression.ts} |
 * | The Tier-A content guardrail | `egressGuard`/`streamChunk` | `@aifudogs/gateway-guardrail` |
 * | Tool-call reassembly and the guardrail seam | `streamChunk` | {@link tool-call.ts} |
 * | Budget enforcement — the `budget` and `complete` steps | `budget`/`complete` | {@link budget.ts} |
 * | Priced usage — the `complete` step that stamps cost and rate-card version | `complete` | {@link pricing.ts} |
 * | The audit chain record | `audit` | {@link audit.ts} |
 * | The default set, in phase order | — | {@link defaults.ts} |
 */

export {
  apiKeyIdentity,
  identityPlugin,
  localIdentityPlugin,
} from './identity.ts'
export type {
  ApiKeyIdentityOptions,
  DevApiKey,
  IdentityPluginOptions,
} from './identity.ts'

export { budgetPlugin } from './budget.ts'
export type { BudgetEstimate, BudgetPluginOptions } from './budget.ts'

export { ENTITLEMENT_ADDRESS_KEY, ENTITLEMENT_PAIRS_KEY, policyPlugin } from './policy.ts'
export type {
  AuthorizationDecision,
  AuthorizationInput,
  Authorizer,
  PolicyPluginOptions,
} from './policy.ts'

export { maxAttemptsOf, resolveRouteCandidates, routePlugin, upstreamPlugin } from './route.ts'
export type {
  RouteCandidateResolution,
  RoutePluginOptions,
  UpstreamPluginOptions,
} from './route.ts'

export { cacheLookupPlugin } from './cache-lookup.ts'
export type { CacheLookupOptions } from './cache-lookup.ts'

export { compressionPlugin } from './compression.ts'
export type { CompressionPluginOptions } from './compression.ts'

export { cacheEntryFor, cacheResponsePlugin, publishableResponse, responseCacheabilityReason, toCachedResponse, uncacheableReason } from './cache-response.ts'
export type { CacheResponseOptions, CacheWriteDefer, ResponseCacheabilityOptions } from './cache-response.ts'

export { auditPlugin } from './audit.ts'
export type { AuditPluginOptions } from './audit.ts'

export { pricingPlugin } from './pricing.ts'
export type { PricingPluginOptions, RateSource } from './pricing.ts'

export { toolCallInspector } from './tool-call.ts'
export type {
  ToolCallDecision,
  ToolCallInspectorOptions,
  ToolCallVerdict,
} from './tool-call.ts'

export { firstPartyPlugins } from './defaults.ts'
export type { FirstPartyPluginOptions } from './defaults.ts'
