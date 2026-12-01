// SPDX-License-Identifier: Apache-2.0
/**
 * The `route` and `upstream` phase producers (D68, D71).
 *
 * The `route` phase decides what the request dials. It resolves the request's
 * **model address** to an ordered pair list. Two forms are callable:
 * `<provider>/<model>` is a pin of one pair, and `<virtual_model>` is the VM's
 * **ring** — every model in admin order, each model's providers in admin order.
 * `<vm>/<model>` is not an address, and neither is a bare model id or a bare
 * provider; the registry classifies and refuses them with the one 404 body.
 *
 * **The strategy selects models, never providers.** `upstreamRouting.strategy`
 * is `disabled` (default) or `round_robin`; the ring always continues from the
 * selected model, so rotation only chooses the start. Within a model the
 * provider list is the failover chain. The round-robin counter is in-memory,
 * per plugin instance (one per process) and per VM, and is injectable so a test
 * can seed it.
 *
 * Health and cooldown **skip** a candidate, never reorder the list. The
 * decision names a **target** — provider, served model, gateway model,
 * credential reference, region, and the target id a cooldown is keyed by — and
 * the ordered candidate list is recorded beside it for the failover executor.
 *
 * The `upstream` phase then turns that route into the provider call. It records
 * a thunk and never consumes it: the stream starts when the handler calls the
 * thunk, after the route headers and the retry window are settled.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, RouteDecision } from '@aifudogs/gateway-core'
import { definePlugin } from '@aifudogs/gateway-plugin'
import { capabilityFor } from '@aifudogs/gateway-policy'
import type { Operation } from '@aifudogs/gateway-policy'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import { MAX_MAX_ATTEMPTS, parseModelAddress, strategyOf } from '@aifudogs/gateway-registry'
import type { AddressClassification, ModelRegistry, UpstreamRoutingStrategy } from '@aifudogs/gateway-registry'
import { entitlementPairsFact } from './policy.ts'

/** The options the route plugin takes. */
export interface RoutePluginOptions {
  /** The plugin name; defaults to `route.registry`. */
  readonly name?: string
  /** The registry the route is resolved from. */
  readonly registry: ModelRegistry
  /**
   * Whether a route target is currently eligible. Async implementations can
   * refresh probe state before deciding. Missing or skipped probe observations
   * should return `true`; rejecting every candidate fails closed with the
   * existing structured no-route error. Cooldown fallback is a separate seam.
   *
   * Readiness **skips** a candidate; it never reorders the ring.
   */
  readonly isTargetReady?: (route: RouteDecision) => boolean | Promise<boolean>
  /**
   * A separate ordered-candidate selector, e.g. cooldown filtering.
   *
   * It receives the readiness-filtered list and returns the candidates that may
   * be attempted, in the order they should be tried. Like readiness, it skips;
   * it must not reorder.
   */
  readonly selectCandidates?: (candidates: readonly RouteDecision[]) => readonly RouteDecision[] | Promise<readonly RouteDecision[]>
  /**
   * The required residency region, or a reader for it.
   *
   * Residency is bound to the caller (D74). When omitted, the route reads the
   * authenticated principal's data region. A fixed string or reader is an
   * explicit deployment constraint and takes precedence over that field.
   */
  readonly region?: string | ((scope: RequestScope, request: GatewayRequest) => string | undefined)
  /**
   * The round-robin start index for one VM request.
   *
   * `eligibleModels` is the number of models the ring may start at. The
   * default is an in-memory per-VM counter that returns `0, 1, …, n-1, 0, …`;
   * a test seeds it by injecting a function.
   */
  readonly roundRobin?: (virtualModel: string, eligibleModels: number) => number
}

/** Filter candidates using the injected readiness decision. */
async function readyCandidates(
  options: RoutePluginOptions,
  candidates: readonly RouteDecision[],
): Promise<RouteDecision[]> {
  const isTargetReady = options.isTargetReady
  if (isTargetReady === undefined || candidates.length === 0) return [...candidates]
  const readiness = await Promise.all(candidates.map(candidate => isTargetReady(candidate)))
  return candidates.filter((_candidate, index) => readiness[index])
}

/** Apply readiness first, then independent selectors such as cooldown. */
async function selectCandidates(
  options: RoutePluginOptions,
  candidates: readonly RouteDecision[],
): Promise<RouteDecision[]> {
  const ready = await readyCandidates(options, candidates)
  return options.selectCandidates === undefined
    ? ready
    : [...await options.selectCandidates(ready)]
}

/** The eligible route set before a virtual model's rotation is applied. */
export interface RouteCandidateResolution {
  /** The registry's classification of the requested address. */
  readonly address: AddressClassification
  /** Every reachable, capable, entitled, ready candidate, in admin order. */
  readonly candidates: readonly RouteDecision[]
}

/**
 * Resolve the same eligible candidate set the route phase will walk.
 *
 * Budget admission runs before `route`, but it must reserve against every
 * target that failover can reach. Keeping visibility, residency, capability,
 * readiness, cooldown and entitlement filtering here prevents the pre-flight
 * estimate from pricing a pair the router would never dial. VM round-robin is
 * deliberately absent: estimating a request must not advance the router's
 * per-process counter.
 * @param options - the registry and the route eligibility seams.
 * @param scope - the admitted request scope.
 * @param request - the request whose address is resolved.
 * @returns the address classification and unrotated eligible candidates.
 */
export async function resolveRouteCandidates(
  options: RoutePluginOptions,
  scope: RequestScope,
  request: GatewayRequest,
): Promise<RouteCandidateResolution> {
  const context = { tenant: scope.tenant }
  const region = regionOf(options, scope, request)
  const constraints = region === undefined ? {} : { region }
  const address = options.registry.classifyAddress(request.model)
  const capability = capabilityFor((request.action ?? 'chat:complete') as Operation)
  const resolved = options.registry.resolveAddress(request.model, context, constraints)
    .filter(candidate => capability === undefined
      || (candidate.gatewayModel !== undefined
        && options.registry.get(candidate.gatewayModel)?.capabilities.includes(capability) === true))
  const candidates = entitlementFiltered(request, await selectCandidates(options, resolved))
  return { address, candidates }
}

/**
 * Drop any candidate outside the key's entitled pair set.
 *
 * The `authorize` phase records the filtered order before this phase runs, so
 * this is the second half of the failover property: every
 * attempted pair is in the key's `M`. When the metadata is absent — an
 * in-process caller, or a plugin set without the policy plugin — this function
 * changes nothing, and the inventory makes that absence visible.
 *
 * The comparison uses the candidate's **gateway** model id, not the served-model
 * name: a target may dial `gpt-4o-2026-01-01` while the key is entitled to
 * `gpt-4o`, and a VM ring spans several gateway models. The fact is decoded and
 * validated by `entitlementPairsFact` in the producing package: this phase does
 * no casting of its own, and a malformed entry fails closed and loudly rather
 * than silently dropping a pair from the set.
 * @param request - the request the `authorize` phase ran on.
 * @param candidates - the ordered candidates, after readiness and cooldown.
 * @returns the candidates in the key's `M`, in the same order.
 * @throws {GatewayError} `internal` when the recorded fact is malformed:
 * a corrupt authorization fact must not widen the route.
 */
function entitlementFiltered(
  request: GatewayRequest,
  candidates: readonly RouteDecision[],
): RouteDecision[] {
  const pairs = entitlementPairsFact(request)
  if (pairs === undefined) return [...candidates]
  const address = parseModelAddress(request.model)
  if (address === undefined) {
    throw new GatewayError('internal', `the entitled request names no model address: "${request.model}"`)
  }
  const allowed = new Set(pairs.map(pair => `${pair.provider}/${pair.model}`))
  return candidates.filter(candidate =>
    allowed.has(`${candidate.provider ?? ''}/${candidate.gatewayModel ?? ''}`))
}

/** The region the request is constrained to, when any. */
function regionOf(
  options: RoutePluginOptions,
  scope: RequestScope,
  request: GatewayRequest,
): string | undefined {
  const region = options.region === undefined
    ? scope.principal?.dataRegion
    : typeof options.region === 'function'
      ? options.region(scope, request)
      : options.region
  return region === undefined || region.length === 0 ? undefined : region
}

/**
 * The metadata key that carries an address's attempt cap to the failover
 * executor.
 */
const MAX_ATTEMPTS = 'route.maxAttempts'

/**
 * The metadata key that carries the served target's pinned revision.
 *
 * Read from the registry descriptor's `snapshot` (the provider's pinned
 * revision) — the one model-version/artifact-digest fact the registry already
 * holds. It is a read-only projection: a target with no snapshot records
 * nothing, so a deployment that does not pin revisions keeps byte-identical
 * records. Exported so the audit producer reads the same key.
 */
export const ROUTE_MODEL_VERSION_KEY = 'route.modelVersion'

/**
 * Read the attempt cap the route phase recorded for this request.
 *
 * A VM address records the VM's declared cap or the eligible-pair count (both
 * capped at {@link MAX_MAX_ATTEMPTS}). A provider-form address records nothing,
 * because it has no failover to bound; the same fallback applies.
 *
 * The value is advisory to the walk: a value that is not a positive integer is
 * ignored in favour of the default, matching `failoverDispatch`, which treats
 * an invalid cap as absent rather than attempting nothing.
 * @param request - the request the `route` phase ran on.
 * @returns the address's attempt cap, or {@link MAX_MAX_ATTEMPTS}.
 */
export function maxAttemptsOf(request: GatewayRequest): number {
  const raw = request.metadata.get(MAX_ATTEMPTS)
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  return Number.isInteger(value) && value >= 1 ? value : MAX_MAX_ATTEMPTS
}

/**
 * Group a candidate list by gateway model, preserving first-appearance order.
 * @param candidates - the filtered ring, in admin order.
 * @returns one bucket per gateway model, in ring order.
 */
function modelsOf(candidates: readonly RouteDecision[]): ReadonlyMap<string, readonly RouteDecision[]> {
  const models = new Map<string, RouteDecision[]>()
  for (const candidate of candidates) {
    const id = candidate.gatewayModel ?? candidate.model
    const bucket = models.get(id)
    if (bucket === undefined) models.set(id, [candidate])
    else bucket.push(candidate)
  }
  return models
}

/**
 * Apply the VM's rotation strategy to the ring.
 *
 * `disabled` starts at the first eligible model. `round_robin` starts at the
 * next eligible model and wraps; within a model the provider order never
 * changes. The counter advances once per VM request, at selection, even if the
 * request later fails over.
 * @param candidates - the filtered ring, in admin order.
 * @param start - the selected model index, or `0` for `disabled`.
 * @returns the ring, rotated to the selected model.
 */
function rotateRing(candidates: readonly RouteDecision[], start: number): RouteDecision[] {
  const models = modelsOf(candidates)
  const buckets = [...models.values()]
  if (buckets.length <= 1 || start <= 0) return [...candidates]
  const offset = start % buckets.length
  return [...buckets.slice(offset), ...buckets.slice(0, offset)].flat()
}

/**
 * Resolve the requested model address into a route.
 *
 * Fail-closed: a request with no route has nothing to dispatch to, and the
 * registry's own errors are the ones a client should see — `not_found` for an
 * address that does not parse or does not exist, `forbidden` with `code:
 * "virtual_model_disabled"` for a disabled VM, and the policy phase's refusal
 * for a missing VM ref. The runtime propagates a plugin's typed
 * `GatewayError` unchanged, so this phase adds no error of its own except the
 * one a residency/readiness filter can create: a model with no eligible target.
 * @param options - the registry, the selectors, the residency source, and the
 * round-robin seam.
 * @returns the plugin.
 */
export function routePlugin(options: RoutePluginOptions): GatewayPlugin {
  // The default counter is per plugin instance, and the composition root
  // creates one: the documented scope is one gateway process. It resets on
  // restart and is not shared between instances.
  const counters = new Map<string, number>()
  const roundRobin = options.roundRobin ?? ((virtualModel: string, eligible: number): number => {
    const current = counters.get(virtualModel) ?? 0
    counters.set(virtualModel, (current + 1) % Math.max(1, eligible))
    return current % Math.max(1, eligible)
  })
  return definePlugin({
    name: options.name ?? 'route.registry',
    phase: 'route',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('route', async (scope, request) => {
        const { address, candidates: filtered } = await resolveRouteCandidates(options, scope, request)
        let candidates: readonly RouteDecision[] = filtered
        if (address.kind === 'virtual_model') {
          const virtualModel = options.registry.virtualModel(address.id)
          const strategy: UpstreamRoutingStrategy = virtualModel === undefined
            ? 'disabled'
            : strategyOf(virtualModel)
          const start = strategy === 'round_robin'
            ? roundRobin(address.id, modelsOf(filtered).size)
            : 0
          candidates = rotateRing(filtered, start)
          request.metadata.set('route.virtualModel', address.id)
          request.metadata.set('route.strategy', strategy)
        }
        if (candidates.length === 0) {
          // A model with no eligible target cannot be dialled; saying so is
          // better than returning a route that would fail at dispatch.
          throw new GatewayError(
            'invalid_request',
            `model "${request.model}" has no target in this deployment`,
            { model: request.model },
          )
        }
        const [route] = candidates
        if (route === undefined) {
          // The empty set is refused above; reaching here would be a resolution
          // bug, not a bad request.
          throw new GatewayError('internal', `route resolution produced no candidate for "${request.model}"`)
        }
        request.route = route
        request.candidates = candidates
        // The requested address is recorded beside the served pair so the audit
        // trail and the ledger can name both.
        request.metadata.set('route.requested', request.model)
        // D71: the target the registry picked is recorded beside the route so
        // the audit trail, the ledger and the dispatch seam name the same
        // deployment (provider, served model), not the client's address.
        if (route.targetId !== undefined) request.metadata.set('route.targetId', route.targetId)
        if (route.gatewayModel !== undefined) request.metadata.set('route.gatewayModel', route.gatewayModel)
        if (route.region !== undefined) request.metadata.set('route.region', route.region)
        // The served target's pinned revision is the model-version evidence
        // the audit chain records. Read-only from the registry descriptor; omit
        // when the target declares no snapshot (never invent a version).
        if (route.gatewayModel !== undefined) {
          const descriptor = options.registry.get(route.gatewayModel)
          if (descriptor !== undefined) {
            const target = descriptor.targets.find(item =>
              item.provider === route.provider && (item.model ?? descriptor.id) === route.model)
            const snapshot = target?.snapshot
            if (snapshot !== undefined && snapshot.length > 0) {
              request.metadata.set(ROUTE_MODEL_VERSION_KEY, snapshot)
            }
          }
        }
        if (address.kind === 'virtual_model') {
          const virtualModel = options.registry.virtualModel(address.id)
          // The default is the eligible pair count, capped: a 3-model VM walks
          // all three by default. An explicit cap (1..10) bounds it.
          const cap = virtualModel?.maxAttempts ?? Math.min(candidates.length, MAX_MAX_ATTEMPTS)
          request.metadata.set(MAX_ATTEMPTS, String(Math.min(cap, MAX_MAX_ATTEMPTS)))
        }
      })
    },
  })
}

/** The options the `upstream` phase producer takes. */
export interface UpstreamPluginOptions {
  /** The plugin name; defaults to `upstream.registry`. */
  readonly name?: string
  /**
   * Resolve the provider call for a request's route.
   *
   * The composition root owns the dispatcher (endpoints, credentials, retry);
   * the phase owns **when** it is recorded and which route it is bound to. The
   * returned thunk must not perform I/O until it is called.
   */
  readonly dispatchFor: (
    request: GatewayRequest,
    scope: RequestScope,
  ) => NonNullable<GatewayRequest['dispatch']>
}

/**
 * Put the provider call behind the phase table (D68).
 *
 * The handler previously chose a dispatcher beside the phase dispatch, so the
 * `upstream` phase — the one slot whose whole meaning is "the provider call" —
 * had no producer. This plugin records the thunk for the route the `route`
 * phase selected and never iterates it: buffering here would break streaming
 * fidelity.
 * @param options - the dispatcher seam.
 * @returns the plugin.
 */
export function upstreamPlugin(options: UpstreamPluginOptions): GatewayPlugin {
  return definePlugin({
    name: options.name ?? 'upstream.registry',
    phase: 'upstream',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('upstream', (scope, request) => {
        request.dispatch = options.dispatchFor(request, scope)
        const route = request.route
        // The endpoint is a fact the console and a trace can show without the
        // secret: the base URL only, never a header bag.
        if (route?.upstream !== undefined) request.metadata.set('upstream.endpoint', route.upstream)
      })
    },
  })
}
