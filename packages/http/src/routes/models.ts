// SPDX-License-Identifier: Apache-2.0
/**
 * `GET /v1/models` and `GET /v1/models/{address}`.
 *
 * A key sees **the addresses it may call**, and there are exactly two address
 * forms:
 *
 * - `<virtual_model>` — one entry per VM the key holds a ref for, with
 *   `also_available_as` naming the pinned `<provider>/<model>` form of every
 *   pair that VM contributes to the key's `M`;
 * - `<provider>/<model>` — one entry per pair in `M` that no VM the key holds
 *   covers. This includes a direct pair that sits in a VM the key does **not**
 *   reference: the key may pin it, not call that VM.
 *
 * `<vm>/<model>` is never listed, because it is not an address: a model inside
 * a VM is backend selection, not a second namespace. A key that holds only a
 * direct pair inside a VM sees the provider address and not the VM, even when
 * the VM contains only that model — the VM ref is the grant.
 *
 * The list is built from the same live expansion the `authorize` phase uses:
 * VMs are read from the registry generation in force, and a direct ref is valid
 * only while its pair remains in the VM catalogue. The `models:list`
 * operation is the whole discovery gate, checked by the `authorize` phase this
 * route runs before touching the registry; a key without it is `403`, never an
 * empty list.
 *
 * The detail route does **not** widen the list. A bare model id, a bare
 * provider, an unknown VM, `<vm>/<model>`, a three-segment path, an address the
 * registry does not know, an invisible model and a pair the key does not hold
 * all produce the **same** `404` body, so a client cannot probe the catalogue.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { GatewayError, renderOpenAIModels } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import type { GatewayRuntime, RequestScope } from '@aifudogs/gateway-plugin'
import { parseModelAddress, strategyOf, virtualModelPairs as registryVirtualModelPairs } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelRegistry, VirtualModel } from '@aifudogs/gateway-registry'
import type { WithAdmission } from '../admission.ts'
import { ROUTES, sendJson } from '../transport.ts'

/** The seams the model routes are composed with. */
export interface ModelsRouteDeps {
  readonly runtime: GatewayRuntime
  readonly registry: ModelRegistry
  readonly modelFilter?: (model: { id: string; provider: string }) => boolean
  readonly withAdmission: WithAdmission
}

/** One concrete `(provider, model)` pair the key holds. */
interface EntitledPair {
  /** The provider that serves it. */
  readonly provider: string
  /** The gateway model id. */
  readonly model: string
}

/** One listed model address, with the facts the wire renderer needs. */
interface ListedModel {
  /** The VM id, or `<provider>/<model>` for a pinned pair. */
  readonly address: string
  /** The served provider, rendered as `owned_by`; absent for a VM entry. */
  readonly provider?: string
  /** The alternate addresses that reach the same entitlement. */
  readonly also: readonly string[]
}

/** The key's effective model set and the direct refs the live ceiling dropped. */
interface KeyEntitlement {
  /** The VM refs the key holds and this generation can grant, in ref order. */
  readonly virtualModels: readonly VirtualModel[]
  /** `M`: the VM-expanded pairs then the direct refs, deduplicated. */
  readonly pairs: readonly EntitledPair[]
  /** The direct refs the live catalogue no longer carries. */
  readonly droppedRefs: readonly string[]
}

/** The pair key the metadata and the catalogue both use. */
function pairKeyOf(pair: EntitledPair): string {
  return `${pair.provider}/${pair.model}`
}

/**
 * The virtual-model refs a principal holds, folding the deprecated alias.
 * @param principal - the verified principal.
 * @returns the refs, in the record's order.
 */
function virtualModelRefs(principal: Principal): readonly string[] {
  return principal.virtualModels ?? principal.groups ?? []
}

/**
 * The pairs one virtual model declares, projected from the registry's one
 * expansion predicate. The entitlement view has no tenant or residency to
 * filter by, so no context is supplied; `addressesOf` applies the tenant
 * visibility and `keyEntitlementOf` owns the dedupe and disabled-VM guard.
 * @param registry - the registry generation.
 * @param virtualModel - the VM.
 * @returns the pairs; an omitted provider list means every target, in order.
 */
export function virtualModelPairs(registry: ModelRegistry, virtualModel: VirtualModel): readonly EntitledPair[] {
  return registryVirtualModelPairs(registry, virtualModel)
    .map(pair => ({ provider: pair.provider, model: pair.model }))
}

/**
 * Expand one principal's entitlement against the registry generation.
 *
 * This mirrors the `authorize` phase's expansion; the two read one rule but
 * live in different packages (the HTTP layer does not depend on the plugin
 * set), so each states it where it is used. A VM the generation does not
 * declare is bundle skew (`503`), never a permission decision; a disabled VM
 * grants nothing.
 * @param registry - the registry generation.
 * @param principal - the verified principal.
 * @returns the held VMs, the key's pairs in VM-then-ref order, and the dropped
 * direct refs.
 * @throws {GatewayError} `unavailable` with `code: "no_entitlement_generation"`
 * when the key names a VM this generation does not declare.
 */
function keyEntitlementOf(registry: ModelRegistry, principal: Principal): KeyEntitlement {
  const virtualModels: VirtualModel[] = []
  const pairs: EntitledPair[] = []
  const seen = new Set<string>()
  const add = (pair: EntitledPair): void => {
    const key = pairKeyOf(pair)
    if (seen.has(key)) return
    seen.add(key)
    pairs.push(pair)
  }
  for (const id of virtualModelRefs(principal)) {
    const virtualModel = registry.virtualModel(id)
    if (virtualModel === undefined) {
      throw new GatewayError(
        'unavailable',
        `the key names the virtual model "${id}", which this registry generation does not declare`,
        { code: 'no_entitlement_generation', virtualModel: id },
      )
    }
    // One entry per ref: a record that names the same VM twice is one grant.
    if (virtualModels.some(held => held.id === virtualModel.id)) continue
    // A disabled VM is the emergency stop: it grants neither address.
    if (virtualModel.disabled === true) continue
    virtualModels.push(virtualModel)
    for (const pair of virtualModelPairs(registry, virtualModel)) add(pair)
  }
  const ceiling = new Set<string>()
  for (const virtualModel of registry.virtualModels) {
    for (const pair of virtualModelPairs(registry, virtualModel)) ceiling.add(pairKeyOf(pair))
  }
  const droppedRefs: string[] = []
  for (const ref of principal.models ?? []) {
    const address = parseModelAddress(ref)
    if (address === undefined
      || address.segments.length !== 2
      || !ceiling.has(`${address.segments[0]}/${address.segments[1]}`)) {
      droppedRefs.push(ref)
      continue
    }
    add({ provider: address.segments[0], model: address.segments[1] })
  }
  return { virtualModels, pairs, droppedRefs }
}

/**
 * Build the address list a key may call.
 *
 * VM entries come first, in the key's ref order; each names its provider
 * alternates in the VM's admin order. The pinned entries follow for every pair
 * in `M` that no held VM covers, in `M` order. A pair reachable both ways is
 * one pair and two addresses: it appears as a VM alternate, never twice.
 * @param registry - the registry generation.
 * @param tenant - the tenant whose visibility applies.
 * @param modelFilter - the deployment's additional predicate, when any.
 * @param key - the expanded entitlement.
 * @returns the listed addresses, deterministically ordered.
 */
function addressesOf(
  registry: ModelRegistry,
  tenant: string,
  modelFilter: ModelsRouteDeps['modelFilter'],
  key: KeyEntitlement,
): readonly ListedModel[] {
  /** Whether one pair is visible to the tenant and the deployment policy. */
  const callable = (pair: EntitledPair): ModelDescriptor | undefined => {
    const descriptor = registry.get(pair.model)
    if (descriptor === undefined || !registry.isVisible(descriptor, { tenant })) return undefined
    if (modelFilter !== undefined && !modelFilter({ id: descriptor.id, provider: pair.provider })) return undefined
    return descriptor
  }
  const listed: ListedModel[] = []
  const covered = new Set<string>()
  for (const virtualModel of key.virtualModels) {
    const also: string[] = []
    for (const pair of virtualModelPairs(registry, virtualModel)) {
      if (callable(pair) === undefined) continue
      const address = pairKeyOf(pair)
      covered.add(address)
      if (!also.includes(address)) also.push(address)
    }
    // A VM whose every pair is invisible or filtered has no callable address;
    // listing it would advertise a 400.
    if (also.length === 0) continue
    listed.push({ address: virtualModel.id, also })
  }
  for (const pair of key.pairs) {
    const address = pairKeyOf(pair)
    if (covered.has(address) || callable(pair) === undefined) continue
    listed.push({ address, provider: pair.provider, also: [] })
  }
  return listed
}

/**
 * The address named by a `/v1/models/{id}` path.
 *
 * The route is registered as a prefix handler because `dsh-host-webserver`
 * matches exact paths and `<prefix>/<anything>`, not path parameters. Both the
 * raw form (`openai/gpt-4o`) and the percent-encoded form
 * (`openai%2Fgpt-4o`) are accepted; a bare id, an empty id and a three-segment
 * path all yield their decoded text, which the grammar then refuses with the
 * one `404` that names what the caller sent.
 * @param rawUrl - the request target.
 * @returns the decoded address, or `undefined`.
 */
function modelAddressFromPath(rawUrl: string | undefined): string | undefined {
  const pathname = new URL(rawUrl ?? '/', 'http://localhost').pathname
  const rest = pathname.slice(ROUTES.models.length)
  if (!rest.startsWith('/')) return undefined
  const segment = rest.slice(1)
  if (segment.length === 0) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch {
    return undefined
  }
  return decoded.length > 0 ? decoded : undefined
}

/**
 * Refuse one retrieval with the route's one `404` body.
 *
 * An unknown address, an unparseable one, an invisible model and a pair the key
 * does not hold are indistinguishable by design: the message and details are
 * the ones the chat route produces for a model it cannot serve. The body echoes
 * the caller's own text, so it reveals nothing about the catalogue.
 * @param wanted - the decoded address, when one was decoded.
 * @returns never; the function throws.
 * @throws {GatewayError} `not_found`.
 */
function unavailable(wanted: string | undefined): never {
  throw new GatewayError('not_found', `model "${wanted ?? ''}" is not available to this tenant`, { model: wanted })
}

/** Build the model list and retrieve handlers. */
export function createModelRoutes(deps: ModelsRouteDeps): {
  list: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  single: (req: IncomingMessage, res: ServerResponse) => Promise<void>
} {
  const { runtime, registry, modelFilter, withAdmission } = deps

  /**
   * Run the `authorize` phase for one discovery request.
   *
   * The phase owns the `models:list` gate and writes nothing the route reads
   * for a list: the route builds the address list from the same principal and
   * registry generation. Running the phase is still mandatory, so a key
   * without the operation gets a `403` rather than an empty list.
   */
  const runAuthorization = async (scope: RequestScope, id: string): Promise<void> => {
    const request: GatewayRequest = {
      requestId: id,
      action: 'models:list',
      model: '*',
      messages: [],
      stream: false,
      principal: scope.principal,
      metadata: new Map(),
    }
    await runtime.run(scope, request, ['authorize'])
  }

  const list = withAdmission('models:list', { allow: ['GET', 'HEAD'] }, async ({ res, scope, id }) => {
    await runAuthorization(scope, id)
    const key = keyEntitlementOf(registry, scope.principal)
    if (key.pairs.length === 0) {
      // A key that resolves to zero models is not legal; `200 []` would
      // hide the configuration error behind the same body as "nothing is
      // listed".
      throw new GatewayError(
        'forbidden',
        'the key has no model entitlement in this registry generation',
        {
          code: 'no_covering_grant',
          ...(key.droppedRefs.length > 0 ? { droppedRefs: key.droppedRefs } : {}),
        },
      )
    }
    const models = addressesOf(registry, scope.tenant, modelFilter, key)
    sendJson(res, 200, renderOpenAIModels(models.map(model => ({
      id: model.address,
      ...(model.provider === undefined ? {} : { provider: model.provider }),
      alsoAvailableAs: model.also,
    }))))
  })

  /**
   * `GET /v1/models/{address}` — one entitled address.
   *
   * Both address forms are accepted. A provider detail names the pinned pair
   * and its capabilities/tiers/region; a VM detail names the VM's entitled
   * models, its upstream-routing strategy and the pinned alternates. The
   * detail never widens the list: an address the list does not offer, a VM ref
   * the key does not hold, and a pair outside `M` are the same `404`.
   */
  const single = withAdmission('models:list', { allow: ['GET', 'HEAD'] }, async ({ res, req, scope, id }) => {
    await runAuthorization(scope, id)
    const wanted = modelAddressFromPath(req.url)
    if (wanted === undefined) unavailable(wanted)
    // The registry owns the address grammar and classification: a bare model
    // id, a bare provider, an unknown VM, `<vm>/<model>` and a three-segment
    // path are its structured `not_found`, which is the same body as a miss.
    const classified = registry.classifyAddress(wanted)
    const key = keyEntitlementOf(registry, scope.principal)
    const entitled = new Set(key.pairs.map(pairKeyOf))

    if (classified.kind === 'provider') {
      const model = registry.get(classified.model)
      if (model === undefined || !registry.isVisible(model, { tenant: scope.tenant })) unavailable(wanted)
      const pairKey = `${classified.provider}/${classified.model}`
      // A pair outside the key's `M` is a discovery miss, not a hint.
      if (!entitled.has(pairKey)) unavailable(wanted)
      const served = registry.resolveAddress(wanted, { tenant: scope.tenant })[0]
      if (served === undefined) unavailable(wanted)
      const gatewayModel = served.gatewayModel ?? classified.model
      if (modelFilter !== undefined && !modelFilter({ id: gatewayModel, provider: served.provider ?? classified.provider })) {
        unavailable(wanted)
      }
      // The other address for the same pair: every VM the key holds that
      // contributes it. One pair, two addresses; the detail names the VM form.
      const also = key.virtualModels
        .filter(virtualModel => virtualModelPairs(registry, virtualModel)
          .some(pair => pairKeyOf(pair) === pairKey))
        .map(virtualModel => virtualModel.id)
      sendJson(res, 200, renderOpenAIModels([{
        id: pairKey,
        provider: served.provider ?? 'aifudogs',
        capabilities: model.capabilities,
        tiers: model.tiers ?? [],
        region: served.region ?? null,
        servingModel: served.model,
        alsoAvailableAs: also,
      }], { detail: true }))
      return
    }

    // The VM address needs the ref; a direct pair is not a substitute.
    if (!virtualModelRefs(scope.principal).includes(classified.id)) unavailable(wanted)
    // The registry refuses a disabled VM with `403 virtual_model_disabled` and
    // returns the ring (every visible pair, in admin order) otherwise.
    const ring = registry.resolveAddress(wanted, { tenant: scope.tenant })
    const pairs = ring.filter(route => modelFilter === undefined
      || modelFilter({ id: route.gatewayModel ?? route.model, provider: route.provider ?? 'aifudogs' }))
    if (pairs.length === 0) unavailable(wanted)
    const virtualModel = registry.virtualModel(classified.id)
    if (virtualModel === undefined) unavailable(wanted)
    const alternates: string[] = []
    const models: Array<{ model: string; providers: string[] }> = []
    const capabilities: string[] = []
    for (const route of pairs) {
      const gatewayModel = route.gatewayModel ?? route.model
      const provider = route.provider ?? 'aifudogs'
      const alternate = `${provider}/${gatewayModel}`
      if (!alternates.includes(alternate)) alternates.push(alternate)
      const entry = models.find(candidate => candidate.model === gatewayModel)
      if (entry === undefined) {
        models.push({ model: gatewayModel, providers: [provider] })
        for (const capability of registry.get(gatewayModel)?.capabilities ?? []) {
          if (!capabilities.includes(capability)) capabilities.push(capability)
        }
      } else if (!entry.providers.includes(provider)) {
        entry.providers.push(provider)
      }
    }
    // A VM has no single serving model: its models are backend selection, so
    // the detail names them (and the strategy that picks the first) instead of
    // inventing one. The pinned alternates are the same pairs, addressable.
    sendJson(res, 200, {
      id: virtualModel.id,
      object: 'model',
      created: 0,
      owned_by: 'aifudogs',
      capabilities,
      models,
      upstream_routing: { strategy: strategyOf(virtualModel) },
      also_available_as: alternates,
    })
  })

  return { list, single }
}
