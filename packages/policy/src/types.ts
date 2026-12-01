// SPDX-License-Identifier: Apache-2.0
/**
 * The authorization contract.
 *
 * Authorization in the gateway is one decision over one shape:
 *
 * ```
 * subject  ×  action  ×  resource  ×  context   →   allow | deny
 * ```
 *
 * The shape is deliberately narrow. It carries no Cordis context, no process
 * handle, and no mutable global, so a decision is reproducible from its four
 * inputs alone — which is what makes an audited decision auditable and a
 * compiled bundle verifiable.
 *
 * **Deny by default.** A decision is `allow` only when a rule says so. There
 * is no "no rule matched, therefore allow" path anywhere in this package.
 */

import { pickScope } from '@aifudogs/gateway-core'
import type { OrgScope, Principal } from '@aifudogs/gateway-core'
import type { Operation } from './operations.ts'

/**
 * The **console** actions the gateway authorizes.
 *
 * Data-plane operations left this catalogue in model groups v2:
 * a role no longer implies `chat:complete`, `messages:complete` or
 * `models:list`, because the data plane consults the key's entitlement and
 * never a role. They are still valid **policy rule** actions — an ABAC rule may
 * narrow a data-plane call — so {@link Action} is the union of this catalogue
 * and {@link Operation}; only the role defaults are console-only.
 */
export const ACTIONS = [
  'session:read',
  'credential:write',
  'org:read',
  'org:write',
  'key:read',
  'key:issue',
  'key:update',
  'key:rotate',
  'key:revoke',
  'budget:read',
  'budget:write',
  'price:read',
  'price:write',
  'usage:read',
  'usage:write',
  'audit:read',
  'audit:verify',
  'policy:read',
  'policy:write',
  'registry:write',
  'scim:read',
  'scim:write',
] as const

/** One console action the gateway authorizes. */
export type ConsoleAction = (typeof ACTIONS)[number]

/**
 * One action a policy rule may name.
 *
 * The union carries both authorities' vocabularies so an ABAC rule can narrow
 * a data-plane operation (`chat:complete`) while a role can only grant a
 * console action. The runtime type of a role's action list is unchanged; the
 * role catalogue is simply the console's.
 */
export type Action = ConsoleAction | Operation

/** The kinds of resource an action can be performed on. */
export const RESOURCE_KINDS = [
  'model',
  'key',
  'org',
  'department',
  'team',
  'project',
  'application',
  'budget',
  'price',
  'usage',
  'audit',
  'policy',
  'scim',
] as const

/** One kind of resource. */
export type ResourceKind = (typeof RESOURCE_KINDS)[number]

/**
 * A scope in the org hierarchy.
 *
 * Every level below the organization is optional, and the levels are ordered:
 * a team is inside a department, a project inside a team, an application
 * inside a project. A scope that skips a level is not a scope. The shape and
 * the path grammar are `gateway-core`'s; this alias keeps the policy API's
 * name.
 */
export type Scope = OrgScope

/** A resolved resource: the thing an action is performed on. */
export interface Resource {
  /** The kind of resource. */
  readonly kind: ResourceKind
  /** The resource id, unique within its kind. */
  readonly id: string
  /** The scope the resource lives under. */
  readonly scope: Scope
  /** The resource's own attributes, consumed by the ABAC rules. */
  readonly attributes: Readonly<Record<string, string>>
}

/** The subject: who is acting. */
export interface Subject {
  /** The principal id. */
  readonly principalId: string
  /** Whether the principal is a human or a service account. */
  readonly principalType: 'user' | 'service_account'
  /** The scope the subject acts in. */
  readonly scope: Scope
  /** The roles the subject carries. */
  readonly roles: readonly string[]
  /** The subject's attributes, consumed by the ABAC rules. */
  readonly attributes: Readonly<Record<string, string>>
}

/** The request context the ABAC rules read. */
export interface AuthorizationContext {
  /** When the request happened; the `time` rules read it. */
  readonly at: Date
  /** The data class the request carries; the `data_class` rules read it. */
  readonly dataClass?: string
  /** The model the request names; the `model` rules read it. */
  readonly model?: string
}

/** The authorization request. */
export interface AuthorizationRequest {
  /** Who is acting. */
  readonly subject: Subject
  /** What they are trying to do. */
  readonly action: Action
  /** What they are trying to do it to. */
  readonly resource: Resource
  /** The ambient context. */
  readonly context: AuthorizationContext
}

/** The wildcard that matches every action or resource kind. */
export type Wildcard = '*'

/** An action, or the wildcard. */
export type ActionLike = Action | Wildcard

/** A resource kind, or the wildcard. */
export type ResourceKindLike = ResourceKind | Wildcard

/** Which engine produced a decision. */
export type AuthorizationEngineName = 'rbac' | 'abac' | 'casbin'

/** The outcome of an authorization decision. */
export interface AuthorizationDecision {
  /** Whether the action is permitted. */
  readonly allowed: boolean
  /** Why — a stable, machine-readable reason code. */
  readonly reason: string
  /** The rule that decided, when a rule decided. */
  readonly rule?: string
  /** Which engine decided. */
  readonly engine: AuthorizationEngineName
}

/**
 * An authorization engine.
 *
 * Two implementations exist: the in-house evaluator (the default) and the
 * Casbin adapter. They are interchangeable, and a property test asserts they
 * agree on the same corpus.
 */
export interface AuthorizationEngine {
  /** The engine's name. */
  readonly name: AuthorizationEngineName
  /**
   * Decide one request.
   * @param request - the request.
   * @returns the decision.
   */
  authorize(request: AuthorizationRequest): AuthorizationDecision
}

/**
 * Build a subject from a scope and a principal's identity.
 *
 * This is the one subject constructor: the data plane's `subjectOf` and the
 * control plane's session both delegate here, so a field the credential
 * carries (notably D26's `path`) reaches the policy scope exactly once.
 * @param scope - the principal's scope.
 * @param principalId - the principal id.
 * @param principalType - the kind of principal.
 * @param roles - the roles the credential carries.
 * @param attributes - the subject's attributes.
 * @returns the subject.
 */
export function subjectOfScope(
  scope: Scope,
  principalId: string,
  principalType: 'user' | 'service_account',
  roles: readonly string[],
  attributes: Readonly<Record<string, string>> = {},
): Subject {
  return {
    principalId,
    principalType,
    scope: pickScope(scope),
    roles,
    attributes,
  }
}

/**
 * Build a subject from the gateway's canonical principal.
 *
 * The principal chain is the authority's ancestry; the subject is that
 * ancestry plus the roles and attributes the credential carries.
 * @param principal - the resolved principal.
 * @param attributes - the subject's attributes.
 * @returns the subject.
 */
export function subjectOf(
  principal: Principal,
  attributes: Readonly<Record<string, string>> = {},
): Subject {
  // D31: there is no anonymous subject. A principal always carries a tenant,
  // so the tenant is the least specific identity we will ever name — never
  // the string `anonymous`, which used to make an unauthenticated request
  // look like a (denied) principal instead of an admission failure.
  const principalId = principal.principalId ?? principal.keyId ?? principal.tenant
  return subjectOfScope(
    {
      orgId: principal.tenant,
      // D81: the subject names ONE node, and the path carries the lineage.
      ...(principal.orgUnitId !== undefined ? { orgUnitId: principal.orgUnitId } : {}),
      // D26: a materialized path is the authority.
      ...(principal.path !== undefined ? { path: principal.path } : {}),
    },
    principalId,
    // D-service-account-policy: a service account is distinguishable from a
    // human in the policy subject; the type travels on the principal.
    principal.principalType === 'service_account' ? 'service_account' : 'user',
    principal.roles,
    attributes,
  )
}
