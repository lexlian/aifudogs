// SPDX-License-Identifier: Apache-2.0
/**
 * The data plane's authorization seam.
 *
 * The control plane compiles a policy bundle and distributes it; the data
 * plane evaluates it **locally**, with no control-plane round trip on the
 * request path. This module is the adapter between the data plane's request
 * shape and the {@link PolicyEvaluator}'s decision shape.
 *
 * The adapter adds no policy of its own. It resolves the principal into a
 * subject, resolves the model into a resource (which is where a malformed
 * model id becomes a deny), and asks the evaluator. A composition root that
 * wants policy enforcement supplies {@link DataPlaneAuthorizer} to the HTTP
 * server's `authorize` option.
 */

import type { Principal } from '@aifudogs/gateway-core'
import { PolicyEvaluator } from './evaluate.ts'
import type { Operation } from './operations.ts'
import { resolveResource } from './resources.ts'
import { subjectOf } from './types.ts'
import type { AuthorizationDecision } from './types.ts'

/**
 * The operation a data-plane request performs.
 *
 * It is the entitlement vocabulary, not the console's action catalogue, so the
 * authorizer and the entitlement check cannot drift: `chat:complete` means the
 * same thing in both.
 */
export type DataPlaneAction = Operation

/** The input the data plane supplies. */
export interface DataPlaneAuthorizationInput {
  /** The caller's principal, when one was resolved. */
  readonly principal?: Principal
  /** The tenant. */
  readonly tenant: string
  /** The action. */
  readonly action: DataPlaneAction
  /** The model the request names. */
  readonly model: string
  /** The request id, for correlation. */
  readonly requestId: string
  /**
   * The data class the guardrail produced for this request (D-abac-authoring).
   *
   * Only the `request`-phase guardrail may set it; it is never read from a
   * request header. A rule that requires `data_class` denies when absent.
   */
  readonly dataClass?: string
}

/** The decision the seam returns. */
export interface DataPlaneAuthorizationDecision {
  /** Whether the request is permitted. */
  readonly allowed: boolean
  /** The stable reason code. */
  readonly reason: string
  /** The rule that decided it, when the engine named one. */
  readonly rule?: string
}

/** The function the HTTP server's `authorize` option takes. */
export type DataPlaneAuthorizer = (input: DataPlaneAuthorizationInput) => DataPlaneAuthorizationDecision

/**
 * Build the data plane's authorizer over a compiled policy.
 * @param evaluator - the evaluator the bundle was loaded into.
 * @param options - the clock, injected for tests.
 * @returns the authorizer.
 */
export function createDataPlaneAuthorizer(
  evaluator: PolicyEvaluator,
  options: { readonly now?: () => Date } = {},
): DataPlaneAuthorizer {
  return (input) => {
    // D31/D-attribution: there is no anonymous subject. A request that
    // reaches authorization without a principal is a deny, not a synthetic
    // identity — admission is the only place an identity can be minted.
    if (input.principal === undefined) {
      return { allowed: false, reason: 'unauthenticated' }
    }
    const subject = subjectOf(input.principal)
    // A model id that does not resolve is a deny: the resource-resolution
    // discipline runs before the policy does.
    const resource = resolveResource('model', input.model, subject.scope)
    if (resource === undefined) {
      const deny: AuthorizationDecision = { allowed: false, reason: 'invalid_resource', engine: 'rbac' }
      return { allowed: deny.allowed, reason: deny.reason }

    }
    // The bundle narrows the entitlement (an explicit deny or an ABAC rule);
    // it is not the grant. See `PolicyEvaluator.narrow`.
    const decision = evaluator.narrow({
      subject,
      action: input.action,
      resource,
      context: {
        at: (options.now ?? (() => new Date()))(),
        model: input.model,
        ...(input.dataClass !== undefined ? { dataClass: input.dataClass } : {}),
      },
    })
    return {
      allowed: decision.allowed,
      reason: decision.reason,
      ...(decision.rule !== undefined ? { rule: decision.rule } : {}),
    }
  }
}
