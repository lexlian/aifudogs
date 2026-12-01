// SPDX-License-Identifier: Apache-2.0
/**
 * The `authorize` phase plugin (D30).
 *
 * Authorization is a decision about a resource, and it needs two facts the
 * `auth` phase produces: the tenant and the principal. It must also happen
 * **before** `budget`, so a refused request never reserves budget, and before
 * `route`, so the design's rule — resolve the resource before any lookup —
 * holds.
 *
 * Since the v2 entitlement the data plane's authority is the **key's
 * entitlement**: the `(provider, model)` pair and the operation, filtered by
 * the model's capability. The compiled policy bundle is an **additional AND**,
 * never the authority: when an authorizer is supplied its deny still applies
 * (ABAC narrows, never widens), and when none is supplied the entitlement is
 * still enforced. The plugin is therefore always registered in the first-party
 * set (an unpoliced deployment is not an unentitled one).
 *
 * The phase records the **filtered pair order** on the request, so the `route`
 * phase cannot attempt a pair the key does not hold — the failover property
 *  is enforced here, before any candidate exists.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { DATA_CLASS_KEY, POLICY_DECISION_KEY, definePlugin } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, PolicyDecisionRecord } from '@aifudogs/gateway-plugin'
import { capabilityFor, evaluateEntitlement, grantsOperation, isOperation, normaliseOperations, operationScope } from '@aifudogs/gateway-policy'
import type { EntitlementPair, Operation, OperationGrant } from '@aifudogs/gateway-policy'
import { parseModelAddress, virtualModelPairs as registryVirtualModelPairs } from '@aifudogs/gateway-registry'
import type { AddressClassification, ModelRegistry, VirtualModel } from '@aifudogs/gateway-registry'

/**
 * The request metadata key that carries the key's filtered pair order.
 *
 * The `authorize` phase writes it; the `route` phase drops any candidate whose
 * pair is not in it. The value is a JSON array of `{ provider, model }`
 * objects, using the gateway model id (never the served-model name).
 */
export const ENTITLEMENT_PAIRS_KEY = 'entitlement.pairs'

/**
 * The request metadata key that carries the requested model address.
 *
 * Recorded for the audit trail and the ledger: it names what the caller asked
 * for, beside the pair the gateway actually attempted.
 */
export const ENTITLEMENT_ADDRESS_KEY = 'entitlement.address'

/**
 * Publish the key's filtered pair order as a typed fact.
 *
 * The shape of the cross-phase fact (`readonly EntitlementPair[]`) is declared
 * here, in the producing package, so the `route` consumer never has to cast an
 * untyped value into a shape it cannot verify. The metadata value stays a
 * JSON string so the audit trail and fixtures keep reading the same wire form;
 * the typed contract is this encode/decode pair, which is the one place that
 * knows the shape.
 * @param request - the request the `authorize` phase ran on.
 * @param pairs - the eligible pair order, in resolution order.
 */
export function setEntitlementPairsFact(request: GatewayRequest, pairs: readonly EntitlementPair[]): void {
  request.metadata.set(ENTITLEMENT_PAIRS_KEY, JSON.stringify(pairs))
}

/**
 * Read the typed pair-order fact the `authorize` phase published.
 *
 * Every entry is validated. A malformed fact is a corrupt authorization
 * record, so it fails closed **and loudly**: silently dropping a bad entry
 * would narrow the set without saying why, and a narrower set is indistinguishable
 * from a correct one on the route. There is no validity-preserving reason to
 * skip an entry, so no entry is skipped.
 * @param request - the request the `authorize` phase ran on.
 * @returns the pairs in resolution order, or `undefined` when no authorize
 * phase ran (an in-process caller, or a plugin set without the policy plugin).
 * @throws {GatewayError} `internal` when the recorded fact is malformed.
 */
export function entitlementPairsFact(request: GatewayRequest): readonly EntitlementPair[] | undefined {
  const raw = request.metadata.get(ENTITLEMENT_PAIRS_KEY)
  if (raw === undefined) return undefined
  let decoded: unknown
  if (typeof raw === 'string') {
    try {
      decoded = JSON.parse(raw)
    } catch {
      throw new GatewayError('internal', 'the entitlement pair fact is not valid JSON')
    }
  } else {
    // A typed value placed directly by a caller that bypassed the wire form.
    decoded = raw
  }
  if (!Array.isArray(decoded)) {
    throw new GatewayError('internal', 'the entitlement pair fact is not an array')
  }
  const pairs: EntitlementPair[] = []
  for (const entry of decoded) {
    if (typeof entry !== 'object' || entry === null) {
      throw new GatewayError('internal', 'the entitlement pair fact contains a non-object entry')
    }
    const pair = entry as { provider?: unknown; model?: unknown }
    if (typeof pair.provider !== 'string' || typeof pair.model !== 'string') {
      throw new GatewayError('internal', 'the entitlement pair fact contains a pair without string provider and model')
    }
    pairs.push({ provider: pair.provider, model: pair.model })
  }
  return pairs
}

/** The input the plugin hands the authorizer. */
export interface AuthorizationInput {
  /**
   * The principal admission verified.
   *
   * Optional only so the remote policy wrapper's structurally compatible seam
   * (which tolerates an unverified principal and answers `unauthenticated`)
   * remains assignable. This plugin never calls the authorizer without one:
   * admission refuses an unidentified request before the `authorize` phase.
   */
  readonly principal?: Principal
  /** The tenant. */
  readonly tenant: string
  /** The operation the request performs. */
  readonly action: Operation
  /**
   * The gateway model id the request resolves to; `'*'` for a list endpoint.
   *
   * The request names a **model address** (`<provider>/<model>` or
   * `<virtual_model>`), but a resource is the model itself, so the adapter is
   * handed the gateway model id (or the VM id). A bundle rule that names a
   * model must not have to restate the provider the caller happened to choose.
   */
  readonly model: string
  /** The request id, for correlation. */
  readonly requestId: string
  /** The data class the guardrail classified in the `request` phase. */
  readonly dataClass?: string
}

/** The decision an authorizer returns. */
export interface AuthorizationDecision {
  /** Whether the request is permitted. */
  readonly allowed: boolean
  /** The stable reason code, when it is not. */
  readonly reason?: string
  /** The rule that decided it, when the engine named one. */
  readonly rule?: string
}

/**
 * The authorization seam the composition root supplies.
 *
 * The parameter is declared bivariantly (a method member's rule) because the
 * distribution package's remote authorizer still names the three operation
 * strings that shipped before v2. Widening that wire type belongs to the
 * migration task; until it lands, this keeps the composition root assignable
 * without editing a package this task does not own. Every operation the seam
 * actually sends is still a shipped one.
 */
export type Authorizer = {
  authorize(input: AuthorizationInput): AuthorizationDecision
}['authorize']

/** The options the policy plugin takes. */
export interface PolicyPluginOptions {
  /** The plugin name; defaults to `policy.bundle`. */
  readonly name?: string
  /**
   * The registry generation the key's entitlement is expanded against.
   *
   * Required: a virtual-model reference is **live**, so the effective pairs
   * come from the generation in force at request time, not from the key
   * record. This is also what makes the data plane independent of a policy
   * bundle.
   */
  readonly registry: ModelRegistry
  /** The compiled-policy authorizer, when a bundle is configured. */
  readonly authorize?: Authorizer
}

/** The key's expanded model set, and the direct refs the live ceiling dropped. */
interface KeyModels {
  /** The effective pairs `M`, in VM-then-ref order, deduplicated. */
  readonly pairs: readonly EntitlementPair[]
  /** The direct refs that no longer name a pair in the catalogue. */
  readonly droppedRefs: readonly string[]
}

/**
 * The pairs one virtual model grants, projected from the registry's one
 * expansion predicate. The entitlement view has no tenant or residency to
 * filter by, so no context is supplied; `expandKeyModels` owns the cross-VM
 * dedupe and the disabled-VM guard.
 * @param registry - the registry generation.
 * @param virtualModel - the VM.
 * @returns the VM's pairs, in VM order.
 */
export function virtualModelPairs(registry: ModelRegistry, virtualModel: VirtualModel): readonly EntitlementPair[] {
  return registryVirtualModelPairs(registry, virtualModel)
    .map(pair => ({ provider: pair.provider, model: pair.model }))
}

/**
 * The tenant ceiling: every pair any virtual model declares.
 *
 * The union of VM pairs is the one authority a direct ref is validated
 * against. It is read from the **whole** registry, not from the key's
 * VMs: a direct ref is legal when an admin approved the pair in any reviewed
 * VM. A disabled VM still contributes its pairs to the ceiling — the emergency
 * stop removes the grant, not the fact that the pair was reviewed.
 * @param registry - the registry generation.
 * @returns the ceiling pair keys, `provider/model`.
 */
function cataloguePairs(registry: ModelRegistry): ReadonlySet<string> {
  const ceiling = new Set<string>()
  for (const virtualModel of registry.virtualModels) {
    for (const pair of virtualModelPairs(registry, virtualModel)) ceiling.add(`${pair.provider}/${pair.model}`)
  }
  return ceiling
}

/** The virtual-model refs a principal holds, folding the deprecated alias. */
function virtualModelRefs(principal: Principal): readonly string[] {
  return principal.virtualModels ?? principal.groups ?? []
}

/**
 * Expand a principal's entitlement against one registry generation.
 *
 * Every VM the principal names is a **live** reference: its pairs are read
 * from this generation, never from a copy in the key record. A direct ref is
 * added only while its pair is in the catalogue; a ref the catalogue
 * dropped is reported, not silently forgotten.
 * @param registry - the registry generation.
 * @param principal - the verified principal.
 * @returns the key's effective pairs and the dropped direct refs.
 * @throws {GatewayError} `unavailable` with `code: "no_entitlement_generation"`
 * when the key names a VM this generation does not declare.
 */
function expandKeyModels(registry: ModelRegistry, principal: Principal): KeyModels {
  const pairs: EntitlementPair[] = []
  const seen = new Set<string>()
  const add = (pair: EntitlementPair): void => {
    const key = `${pair.provider}/${pair.model}`
    if (seen.has(key)) return
    seen.add(key)
    pairs.push(pair)
  }
  for (const id of virtualModelRefs(principal)) {
    const virtualModel = registry.virtualModel(id)
    if (virtualModel === undefined) {
      // Bundle skew, not a permission decision: the key references a VM the
      // loaded generation does not have, so the gateway cannot say what the key
      // is entitled to. 503, never 403.
      throw new GatewayError(
        'unavailable',
        `the key names the virtual model "${id}", which this registry generation does not declare`,
        { code: 'no_entitlement_generation', virtualModel: id },
      )
    }
    // A disabled VM is the emergency stop: it grants nothing. The
    // requested-address case is refused by the registry with
    // `virtual_model_disabled`.
    if (virtualModel.disabled === true) continue
    for (const pair of virtualModelPairs(registry, virtualModel)) add(pair)
  }
  const ceiling = cataloguePairs(registry)
  const droppedRefs: string[] = []
  for (const ref of principal.models ?? []) {
    const address = parseModelAddress(ref)
    if (address === undefined
      || address.segments.length !== 2
      || !ceiling.has(`${address.segments[0]}/${address.segments[1]}`)) {
      // The catalogue is the live authority, so a pair the last VM dropped
      // stops resolving on the next generation even when a key holds it
      // directly.
      droppedRefs.push(ref)
      continue
    }
    add({ provider: address.segments[0], model: address.segments[1] })
  }
  return { pairs, droppedRefs }
}

/**
 * The operation a request names, defaulting to chat completion.
 * @param request - the request.
 * @returns the operation.
 */
function actionOf(request: { readonly action?: string }): string {
  return request.action ?? 'chat:complete'
}

/** A stable spelling of a pair, for the request metadata and comparisons. */
function pairKeyOf(pair: EntitlementPair): string {
  return `${pair.provider}/${pair.model}`
}

/**
 * Enforce the key's entitlement, then the optional policy bundle.
 *
 * The contract's refusal codes:
 *
 * | Code | Status | When |
 * |---|---|---|
 * | `model_not_found` | 404 | the model is not an address |
 * | `no_covering_grant` | 403 | the address resolves to a pair the key does not hold, or a VM address lacks the VM ref |
 * | `role_lacks_permission` | 403 | the pair is held but the operation is not granted |
 * | `virtual_model_disabled` | 403 | a held VM is disabled |
 * | `no_entitlement_generation` | 503 | the key names a VM this generation lacks |
 * | `invalid_request` | 400 | no candidate can perform the operation |
 * @param options - the registry and the optional authorizer.
 * @returns the plugin.
 */
export function policyPlugin(options: PolicyPluginOptions): GatewayPlugin {
  const authorize = options.authorize
  const registry = options.registry
  return definePlugin({
    name: options.name ?? 'policy.bundle',
    phase: 'authorize',
    onError: 'fail-closed',
    apply(_ctx, hooks) {
      hooks.on('authorize', (scope, request) => {
        const action = actionOf(request)
        if (!isOperation(action)) {
          // The route sets the action from core's union; anything else is a
          // programming fault, not a caller's permission decision.
          throw new GatewayError('internal', `the request names the unknown operation "${action}"`)
        }
        const operation: Operation = action
        let operations: OperationGrant
        try {
          operations = normaliseOperations(scope.principal.operations ?? [])
        } catch (error) {
          // A stored operation outside the vocabulary is a bad key record; the
          // request fails with the code the normaliser produced.
          if (error instanceof GatewayError) throw error
          throw new GatewayError('invalid_request', 'the key carries an unusable operation grant')
        }
        // D-abac-authoring: the class comes from the scope, where only the
        // guardrail writes it. A request header never reaches this value.
        const dataClass = scope.getData(DATA_CLASS_KEY)
        const classification = typeof dataClass === 'string' && dataClass.length > 0 ? dataClass : undefined

        /**
         * Hand the bundle's verdict to audit and refuse a deny.
         *
         * It runs **after** the entitlement passes: the bundle narrows the
         * key's authority, it never widens it. The bundle sees the gateway
         * model id (or the VM id for a VM address), not the provider segment:
         * a resource is the model, and a rule must not restate the provider
         * the caller chose.
         */
        const decideWithBundle = (model: string): void => {
          if (authorize === undefined) return
          const decision = authorize({
            principal: scope.principal,
            tenant: scope.tenant,
            action: operation,
            model,
            requestId: scope.requestId,
            ...(classification !== undefined ? { dataClass: classification } : {}),
          })
          scope.setData(POLICY_DECISION_KEY, {
            allowed: decision.allowed,
            ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
            ...(decision.rule !== undefined ? { rule: decision.rule } : {}),
            ...(classification !== undefined ? { dataClass: classification } : {}),
          } satisfies PolicyDecisionRecord)
          if (!decision.allowed) {
            throw new GatewayError('forbidden', 'the request is not permitted by the policy', {
              reason: decision.reason ?? 'policy_denied',
            })
          }
        }

        // A list endpoint names no model: its whole gate is the key's
        // `models:list` grant. The route builds the address list itself, from
        // the same live expansion, so no per-model predicate is installed.
        if (operation === 'models:list') {
          if (!grantsOperation(operations, 'models:list')) {
            throw new GatewayError('forbidden', 'the key does not hold the operation "models:list"', {
              code: 'role_lacks_permission',
              operation: 'models:list',
            })
          }
          return
        }

        // A gateway-owned operation that names no model (`files:*`,
        // `batches:*`) is checked against the grant alone. It records no
        // pair order: there is no model to route.
        if (operationScope(operation) === 'key') {
          if (!grantsOperation(operations, operation)) {
            throw new GatewayError('forbidden', `the key does not hold the operation "${operation}"`, {
              code: 'role_lacks_permission',
              operation,
            })
          }
          decideWithBundle('*')
          return
        }

        // The grammar decides whether the text is an address at all; the
        // registry decides what a one-segment token names. A one-segment token
        // the key **references** but this generation lacks is bundle skew, not
        // a discovery miss: `503 no_entitlement_generation`, never 404
        //The check has to run before classification,
        // because classification cannot tell a missing VM from a bare model id.
        const parsed = parseModelAddress(request.model)
        if (parsed === undefined) {
          throw new GatewayError(
            'not_found',
            `model "${request.model}" is not available to this tenant`,
            { code: 'model_not_found', model: request.model },
          )
        }
        const refs = virtualModelRefs(scope.principal)
        if (parsed.segments.length === 1
          && refs.includes(parsed.segments[0])
          && registry.virtualModel(parsed.segments[0]) === undefined) {
          throw new GatewayError(
            'unavailable',
            `the key names the virtual model "${parsed.segments[0]}", which this registry generation does not declare`,
            { code: 'no_entitlement_generation', virtualModel: parsed.segments[0] },
          )
        }
        const address: AddressClassification = registry.classifyAddress(request.model)

        // A VM address needs the ref. A direct pair is not a substitute, even
        // when the VM currently contains only that model: the VM
        // definition is live, so the pair would silently gain its future
        // membership.
        if (address.kind === 'virtual_model' && !refs.includes(address.id)) {
          throw new GatewayError(
            'forbidden',
            `the key does not hold the virtual model "${address.id}"`,
            { code: 'no_covering_grant', virtualModel: address.id, model: request.model },
          )
        }

        const keyModels = expandKeyModels(registry, scope.principal)

        // Resolve the address to its ordered pairs. The VM form is a ring over
        // several models; the provider form is exactly one pair.
        const resolved = registry.resolveAddress(request.model, { tenant: scope.tenant })
        if (keyModels.pairs.length === 0) {
          throw new GatewayError('forbidden', 'the key has no model entitlement in this registry generation', {
            code: 'no_covering_grant',
            ...(keyModels.droppedRefs.length > 0 ? { droppedRefs: keyModels.droppedRefs } : {}),
          })
        }
        const entitled = new Set(keyModels.pairs.map(pairKeyOf))
        const pairs: EntitlementPair[] = []
        const resolvedSeen = new Set<string>()
        for (const resolvedDecision of resolved) {
          const model = resolvedDecision.gatewayModel
          if (model === undefined) continue
          const pair = { provider: resolvedDecision.provider ?? '', model }
          const key = pairKeyOf(pair)
          if (!entitled.has(key) || resolvedSeen.has(key)) continue
          resolvedSeen.add(key)
          pairs.push(pair)
        }
        if (pairs.length === 0) {
          throw new GatewayError(
            'forbidden',
            `the key is not entitled to the model address "${request.model}"`,
            {
              code: 'no_covering_grant',
              model: request.model,
              ...(keyModels.droppedRefs.length > 0 ? { droppedRefs: keyModels.droppedRefs } : {}),
            },
          )
        }

        const requested = address.kind === 'provider'
          ? { kind: 'provider' as const, segment: address.provider, model: address.model }
          : { kind: 'virtual_model' as const, segment: address.id }

        // The decision order is the design's table and belongs to
        // `evaluateEntitlement`: the pair, then the operation, then the
        // capability. It runs over the **entitled** pairs, with their union of
        // capabilities, because the union is what answers "can any candidate do
        // it" — so a key that holds only `chat:complete` is told
        // `role_lacks_permission` even when the model it named also cannot
        // embed. The missing grant is the caller's first fault; the capability
        // is the model's.
        const entitledCapabilities = new Set<string>()
        for (const pair of pairs) {
          for (const capability of registry.get(pair.model)?.capabilities ?? []) entitledCapabilities.add(capability)
        }
        const decision = evaluateEntitlement({
          pairs,
          operations,
          capabilities: [...entitledCapabilities],
          requested,
          operation,
        })
        if (!decision.allowed) {
          if (decision.reason === 'role_lacks_permission') {
            throw new GatewayError(
              'forbidden',
              `the key does not hold the operation "${operation}" for "${request.model}"`,
              { code: 'role_lacks_permission', operation, model: request.model },
            )
          }
          if (decision.reason === 'capability') {
            throw new GatewayError(
              'invalid_request',
              `the model "${request.model}" cannot perform "${operation}"`,
              { code: 'capability', operation, model: request.model },
            )
          }
          throw new GatewayError(
            'forbidden',
            `the key is not entitled to the model address "${request.model}"`,
            {
              code: 'no_covering_grant',
              model: request.model,
              ...(keyModels.droppedRefs.length > 0 ? { droppedRefs: keyModels.droppedRefs } : {}),
            },
          )
        }

        // Eligibility is per model, not per address: a VM ring may span models
        // with different capabilities, and a model that cannot perform the
        // operation must never be attempted. The decision above passed on the
        // union, so at least one candidate is capable; this filter names which
        // ones the route may attempt. It stays as the guard that keeps a
        // future caller from recording an incapable pair (the ring rule: one
        // capable model in the ring is enough).
        const requiredCapability = capabilityFor(operation)
        const eligible = requiredCapability === undefined
          ? pairs
          : pairs.filter(pair => registry.get(pair.model)?.capabilities.includes(requiredCapability) === true)
        if (eligible.length === 0) {
          throw new GatewayError(
            'invalid_request',
            `the model "${request.model}" cannot perform "${operation}"`,
            { code: 'capability', operation, model: request.model },
          )
        }

        // Record the filtered order so `route` cannot attempt a pair the key
        // does not hold. The typed fact owns the shape; `route`
        // reads it through `entitlementPairsFact`, never through a cast of its
        // own, so the two phases agree on one declaration of the contract.
        setEntitlementPairsFact(request, eligible)
        request.metadata.set(ENTITLEMENT_ADDRESS_KEY, request.model)
        decideWithBundle(address.kind === 'provider' ? address.model : address.id)
      })
    },
  })
}
