// SPDX-License-Identifier: Apache-2.0
/**
 * The entitlement decision (model groups and the authorization contract).
 *
 * One function, one home: the route plugin, the models route and the policy
 * plugin all ask this module whether a key may perform an operation on a model
 * address. None of them re-implements a piece of the truth table, because a
 * second copy of an authorization rule is a second authority.
 *
 * The table, in the design's order:
 *
 * | key has the pair | op in key.O | model supports op | result |
 * |---|---|---|---|
 * | no | — | — | `no_covering_grant` |
 * | yes | no | — | `role_lacks_permission` |
 * | yes | yes | no | `capability` |
 * | yes | yes | yes | allow |
 *
 * The function is **pure over plain data**: it does not import the registry,
 * and it does not expand a group. The caller has already built the key's pair
 * set from the live registry generation (the group reference is live), so this
 * module decides only what the design's table says.
 */

import { capabilityFor, grantsOperation, operationScope } from './operations.ts'
import type { Operation, OperationGrant } from './operations.ts'

/**
 * The shape of a model address, structurally identical to the registry's
 * `ModelAddress`.
 *
 * It is declared here rather than imported so this package keeps its one
 * dependency edge (`gateway-core`). The registry's type is assignable to it.
 */
export interface EntitlementAddress {
  /** Whether the address pins a provider or names a virtual model. */
  readonly kind: 'provider' | 'virtual_model'
  /** The provider id or the virtual-model id — the address's first segment. */
  readonly segment: string
  /** The gateway model id; present only for the provider form. */
  readonly model?: string
}

/** One concrete `(provider, model)` pair. */
export interface EntitlementPair {
  /** The provider that serves the model. */
  readonly provider: string
  /** The gateway model id (`id`, not the vendor's served-model name). */
  readonly model: string
}

/** What the entitlement decision can refuse. */
export type EntitlementSubject = 'model' | 'operation' | 'pair'

/** The facts one entitlement decision is made from. */
export interface EntitlementRequest {
  /**
   * The key's effective model set `M`.
   *
   * The caller builds it from the live registry generation: every virtual model
   * the key names, expanded to its pairs, plus its direct refs while they
   * remain in the catalogue. For a VM address the caller passes the resolved
   * pairs already intersected with `M`, so the pair check is a membership test
   * either way.
   */
  readonly pairs: readonly EntitlementPair[]
  /** The key's effective operation set `O`. */
  readonly operations: OperationGrant
  /**
   * The model's declared capabilities.
   *
   * For a VM address the caller passes the **union** of its candidate models'
   * capabilities: the capability check is "does any candidate support it",
   * which the union answers. Plain strings: this package does not depend on the
   * registry, which owns the capability vocabulary.
   */
  readonly capabilities: readonly string[]
  /** The requested address: `<provider>/<model>` or `<virtual_model>`. */
  readonly requested: EntitlementAddress
  /** The operation the request performs. */
  readonly operation: Operation
}

/** The outcome of an entitlement decision. */
export type EntitlementDecision =
  | { readonly allowed: true }
  | {
    readonly allowed: false
    readonly reason: 'no_covering_grant' | 'role_lacks_permission' | 'capability'
  }

/**
 * Whether the requested address names a pair the key holds.
 *
 * A provider address names exactly one pair, so the test is exact. A group
 * address names a list whose members the caller has already filtered to `M`;
 * the test is therefore "is one of these pairs the requested model", never a
 * comparison against the group id (which is a namespace, not a provider).
 * @param request - the decision input.
 * @returns whether the pair check passes.
 */
function pairCovered(request: EntitlementRequest): boolean {
  if (request.requested.kind === 'virtual_model') {
    // The caller has already checked the key's `virtualModels[]` ref and
    // filtered the VM's pairs to M, so a non-empty list is the grant.
    return request.pairs.length > 0
  }
  return request.pairs.some(pair =>
    pair.provider === request.requested.segment && pair.model === request.requested.model)
}

/**
 * Decide whether a key may perform an operation on a model address.
 *
 * The order is the design's and is not an implementation detail: a key with no
 * pair is told `no_covering_grant` even when the operation is also missing,
 * because the model is the first thing the request named. A key-scoped
 * operation (`files:*`, `batches:*`, `models:list`) skips the pair check
 * entirely; a `fine_tuning:*` operation runs all three checks because its
 * request names a model. The capability check is skipped when the
 * operation names no capability (`tokenize:count`, the gateway-owned families).
 * @param request - the key's sets, the model's capabilities, the address and
 * the operation.
 * @returns the decision: `{ allowed: true }`, or a refusal naming the subject
 * that failed.
 */
export function evaluateEntitlement(request: EntitlementRequest): EntitlementDecision {
  if (operationScope(request.operation) === 'pair' && !pairCovered(request)) {
    return { allowed: false, reason: 'no_covering_grant' }
  }
  if (!grantsOperation(request.operations, request.operation)) {
    return { allowed: false, reason: 'role_lacks_permission' }
  }
  const capability = capabilityFor(request.operation)
  if (capability !== undefined && !request.capabilities.includes(capability)) {
    return { allowed: false, reason: 'capability' }
  }
  return { allowed: true }
}
