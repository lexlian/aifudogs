// SPDX-License-Identifier: Apache-2.0
/**
 * The in-house RBAC evaluator.
 *
 * This is the **default** authorization engine. It is deliberately small: a
 * role catalogue, a set of scoped grants, and a set of explicit denies.
 *
 * The model is the one the control plane's delegation rules produce:
 *
 * ```
 * grant(role, principal, scope)
 *   → the principal holds `role` over `scope` and everything beneath it
 * ```
 *
 * A request is allowed when a grant covers the request's resource scope and
 * the granted role permits the action on that kind of resource. An explicit
 * deny always wins over an allow — the same deny-override semantics Cedar
 * uses, and the reason a compromised role can be carved back without
 * rewriting the role.
 *
 * **Console authority only.** Since v2 the data plane's
 * authority is the key's entitlement (`(provider, model) ∈ M`, `operation ∈ O`,
 * capability), not a role or delegation. The catalogue below therefore carries
 * no data-plane operation: `admin`'s `ANY` is the **console's** wildcard, and
 * no role grants `chat:complete`, `messages:complete` or `models:list`. A
 * data-plane request never reaches this evaluator for an entitlement decision;
 * the optional ABAC seam may still narrow one.
 *
 * **Deny by default.** `authorize()` returns `allow` only when a grant says
 * so. A subject with no grants, a grant over a sibling scope, or a grant
 * whose role does not list the action are all denied.
 */

import { scopeCovers } from './scope.ts'
import type {
  Action,
  ActionLike,
  AuthorizationDecision,
  AuthorizationEngine,
  AuthorizationRequest,
  ResourceKind,
  ResourceKindLike,
  Scope,
} from './types.ts'

/** The wildcard that matches every action or resource kind. */
export const ANY = '*'

/** The definition of one role. */
export interface RoleDefinition {
  /** The role's name. */
  readonly name: string
  /**
   * The actions the role permits.
   *
   * `'*'` permits every action. A role that lists no action permits none.
   */
  readonly actions: readonly ActionLike[]
  /**
   * The resource kinds the role may act on.
   *
   * `'*'` permits every kind. A role that lists no kind permits none.
   */
  readonly resources: readonly ResourceKindLike[]
}

/** A grant: a role over a scope, held by a principal. */
export interface RoleGrant {
  /** The principal that holds the role. */
  readonly principalId: string
  /** The role. */
  readonly role: string
  /** The scope the role is granted over. */
  readonly scope: Scope
}

/**
 * A control-plane role mapping (D-role-mapping).
 *
 * An asserted role — from an IdP claim, a virtual key, or SCIM — is an input,
 * never an authority. The mapping row names the gateway role it becomes and
 * the scope it covers; an unmapped role grants nothing. `scope` defaults to
 * the organization when the control plane stores the row.
 */
export interface RoleMapping {
  /** The role the IdP, key, or directory asserts. */
  readonly externalRole: string
  /** The gateway role it maps to. */
  readonly role: string
  /** The scope the resulting role is held over. */
  readonly scope: Scope
}

/** An explicit deny, which overrides every allow. */
export interface DenyRule {
  /** The principal, or `'*'` for any principal. */
  readonly principalId?: string
  /** The role, or `'*'` for any role. */
  readonly role?: string
  /** The scope the deny applies over. */
  readonly scope: Scope
  /** The actions denied; `'*'` denies every action. */
  readonly actions: readonly ActionLike[]
  /** The resource kinds denied; `'*'` denies every kind. */
  readonly resources: readonly ResourceKindLike[]
}

/** The RBAC half of a policy. */
export interface RbacPolicy {
  /** The role catalogue, keyed by role name. */
  readonly roles: Readonly<Record<string, RoleDefinition>>
  /** The grants. */
  readonly grants: readonly RoleGrant[]
  /** The explicit denies. */
  readonly denies: readonly DenyRule[]
  /** The role mappings; absent means an asserted role grants nothing. */
  readonly mappings?: readonly RoleMapping[]
}

/**
 * The mappings an asserted role resolves to over a scope.
 *
 * A mapping that names a role the catalogue does not define is inert: the
 * control plane's compiler rejects it, and a hand-edited bundle cannot widen
 * authority through a dangling name.
 * @param policy - the RBAC policy.
 * @param roles - the asserted roles the subject carries.
 * @param target - the scope being acted on.
 * @returns the mapped gateway roles that cover the target.
 */
export function mappedRoles(
  policy: Pick<RbacPolicy, 'mappings'>,
  roles: readonly string[],
  target: Scope,
): readonly string[] {
  const mappings = policy.mappings ?? []
  if (roles.length === 0 || mappings.length === 0) return []
  return mappings
    .filter(mapping => roles.includes(mapping.externalRole) && scopeCovers(mapping.scope, target))
    .map(mapping => mapping.role)
}

/**
 * The denial reason both engines report.
 *
 * The allow branches (`role_grant`, `role_mapping`) are decided by the caller;
 * this is the taxonomy for a request no grant or mapping permitted. It is the
 * single derivation the in-house evaluator and the Casbin adapter share, so the
 * reason code an auditor reads does not depend on which engine ran.
 *
 * `unmapped_role` names the one case where the subject's own credential is the
 * problem: some asserted role has no mapping over the target. A mapped role
 * that lacks the permission, and a mapped role the catalogue does not define,
 * both fall through to `no_covering_grant` — the target has no grant that
 * covers it.
 * @param grants - the policy's grants.
 * @param mappings - the policy's role mappings.
 * @param principalId - the principal the request acts as.
 * @param roles - the roles the subject asserts.
 * @param target - the scope being acted on.
 * @returns the reason, and whether any grant covers the target at all.
 */
export function denialReason(
  grants: readonly RoleGrant[],
  mappings: readonly RoleMapping[],
  principalId: string,
  roles: readonly string[],
  target: Scope,
): {
  readonly reason: 'unmapped_role' | 'no_covering_grant' | 'role_lacks_permission'
  readonly covering: boolean
} {
  const covering = grants.some(grant =>
    grant.principalId === principalId && scopeCovers(grant.scope, target))
  if (!covering && unmappedRoles(mappings, roles, target)) {
    return { reason: 'unmapped_role', covering }
  }
  return { reason: covering ? 'role_lacks_permission' : 'no_covering_grant', covering }
}

/** Whether any asserted role exists but has no mapping over the target. */
function unmappedRoles(
  mappings: readonly RoleMapping[],
  roles: readonly string[],
  target: Scope,
): boolean {
  if (roles.length === 0) return false
  return roles.some(role => !mappings.some(mapping =>
    mapping.externalRole === role && scopeCovers(mapping.scope, target)))
}

/**
 * The role catalogue the control plane ships with.
 *
 * The delegated-admin roles are the ones the plan names: an organization
 * admin, a department admin, a team admin. The rest are the ordinary
 * operational roles. Every role is scoped by its grant — the catalogue
 * describes *what* a role may do, and the grant says *where*.
 */
export const DEFAULT_ROLES: Readonly<Record<string, RoleDefinition>> = {
  /**
   * Everything, in its delegated subtree (D84). Kind-agnostic: there is no
   * `division_admin`, because a `division` is a node, not a role.
   */
  admin: {
    name: 'admin',
    actions: [ANY],
    resources: [ANY],
  },
  /**
   * Day-to-day operation of the tree, keys, budgets and registry publications.
   * No SCIM provisioning and no policy authoring - those are `admin`. A VM write
   * publishes the signed registry generation, so it is its own capability;
   * `registry:write` grants that without granting `policy:write`.
   */
  operator: {
    name: 'operator',
    actions: [
      'session:read',
      'credential:write',
      'org:read', 'org:write',
      'key:read', 'key:issue', 'key:rotate', 'key:revoke',
      'budget:read', 'budget:write',
      'usage:read',
      'audit:read',
      'registry:write',
    ],
    resources: [ANY],
  },
  /** Read-only across the recorded surface. */
  viewer: {
    name: 'viewer',
    actions: [
      'session:read',
      'credential:write',
      'org:read',
      'key:read',
      'budget:read',
      'usage:read',
      'audit:read',
    ],
    resources: [ANY],
  },
  auditor: {
    name: 'auditor',
    actions: ['session:read', 'credential:write', 'audit:read', 'audit:verify', 'org:read', 'budget:read', 'usage:read'],
    resources: [ANY],
  },
  billing_viewer: {
    name: 'billing_viewer',
    actions: ['session:read', 'credential:write', 'budget:read', 'price:read', 'usage:read'],
    resources: [ANY],
  },
}

/** Whether a list contains the wildcard or a value. */
function matches(list: readonly string[], value: string): boolean {
  return list.includes(ANY) || list.includes(value)
}

/** Whether a role permits an action on a resource kind. */
function permits(role: RoleDefinition | undefined, action: Action, kind: ResourceKind): boolean {
  return role !== undefined
    && matches(role.actions as readonly string[], action)
    && matches(role.resources as readonly string[], kind)
}

/**
 * The first direct grant that permits the request, in grant order.
 *
 * This is the allow half of the taxonomy both engines share: a direct grant
 * wins over a mapped asserted role, so the audit reason is deterministic.
 * @param policy - the role catalogue and grants.
 * @param principalId - the acting principal.
 * @param action - the action.
 * @param kind - the resource kind.
 * @param target - the resource scope.
 * @returns the role that decided, or `undefined`.
 */
export function decidingGrant(
  policy: Pick<RbacPolicy, 'roles' | 'grants'>,
  principalId: string,
  action: Action,
  kind: ResourceKind,
  target: Scope,
): string | undefined {
  for (const grant of policy.grants) {
    if (grant.principalId !== principalId || !scopeCovers(grant.scope, target)) continue
    if (permits(policy.roles[grant.role], action, kind)) return grant.role
  }
  return undefined
}

/**
 * The first mapped asserted role that permits the request, in mapping order.
 * @param policy - the role catalogue and mappings.
 * @param roles - the asserted roles.
 * @param action - the action.
 * @param kind - the resource kind.
 * @param target - the resource scope.
 * @returns the gateway role that decided, or `undefined`.
 */
export function decidingMappedRole(
  policy: Pick<RbacPolicy, 'roles' | 'mappings'>,
  roles: readonly string[],
  action: Action,
  kind: ResourceKind,
  target: Scope,
): string | undefined {
  for (const role of mappedRoles(policy, roles, target)) {
    if (permits(policy.roles[role], action, kind)) return role
  }
  return undefined
}

/**
 * The in-house evaluator.
 *
 * The evaluator is stateless and side-effect free: the same policy and the
 * same request always produce the same decision, which is what makes an
 * audited decision reproducible.
 */
export class RbacEvaluator implements AuthorizationEngine {
  /** The engine's name. */
  readonly name = 'rbac' as const

  private readonly roles: Readonly<Record<string, RoleDefinition>>
  private readonly grants: readonly RoleGrant[]
  private readonly denies: readonly DenyRule[]
  private readonly mappings: readonly RoleMapping[]

  constructor(policy: RbacPolicy) {
    this.roles = policy.roles
    this.grants = policy.grants
    this.denies = policy.denies ?? []
    this.mappings = policy.mappings ?? []
  }

  /**
   * Decide one request.
   *
   * The order is fixed: an explicit deny is checked first, then the grants.
   * A deny that matches wins even when a grant also matches.
   * @param request - the request.
   * @returns the decision.
   */
  authorize(request: AuthorizationRequest): AuthorizationDecision {
    const denied = this.denies.find(rule => this.denyMatches(rule, request))
    if (denied !== undefined) {
      return {
        allowed: false,
        reason: 'explicit_deny',
        engine: this.name,
        ...(denied.role !== undefined ? { rule: denied.role } : {}),
      }
    }

    // The same precedence both engines use: a direct grant decides before a
    // mapped asserted role, so the reason and rule are deterministic.
    const granted = decidingGrant(
      { roles: this.roles, grants: this.grants },
      request.subject.principalId,
      request.action,
      request.resource.kind,
      request.resource.scope,
    )
    if (granted !== undefined) {
      return { allowed: true, reason: 'role_grant', engine: this.name, rule: granted }
    }

    // D-role-mapping: an asserted role becomes authority only through a
    // control-plane mapping that covers the target scope.
    const mapped = decidingMappedRole(
      { roles: this.roles, mappings: this.mappings },
      request.subject.roles,
      request.action,
      request.resource.kind,
      request.resource.scope,
    )
    if (mapped !== undefined) {
      return { allowed: true, reason: 'role_mapping', engine: this.name, rule: mapped }
    }

    const denial = denialReason(
      this.grants,
      this.mappings,
      request.subject.principalId,
      request.subject.roles,
      request.resource.scope,
    )
    return { allowed: false, reason: denial.reason, engine: this.name }
  }

  /**
   * Whether a deny rule matches a request.
   *
   * A rule that names no principal matches every principal; a rule that
   * names no role matches every role. The scope must cover the resource's
   * scope — a deny over one subtree does not deny a sibling.
   * @param rule - the deny rule.
   * @param request - the request.
   * @returns whether the rule matches.
   */
  private denyMatches(rule: DenyRule, request: AuthorizationRequest): boolean {
    if (rule.principalId !== undefined && rule.principalId !== ANY && rule.principalId !== request.subject.principalId) {
      return false
    }
    if (rule.role !== undefined && rule.role !== ANY
      && !this.holdsRole(request.subject.principalId, rule.role)
      && !this.holdsMappedRole(request.subject.roles, rule.role)) {
      return false
    }
    if (!scopeCovers(rule.scope, request.resource.scope)) return false
    if (!matches(rule.actions as readonly string[], request.action)) return false
    if (!matches(rule.resources as readonly string[], request.resource.kind)) return false
    return true
  }

  /**
   * Whether a principal holds a role over any scope.
   * @param principalId - the principal.
   * @param role - the role.
   * @returns whether the grant exists.
   */
  private holdsRole(principalId: string, role: string): boolean {
    return this.grants.some(grant => grant.principalId === principalId && grant.role === role)
  }

  /**
   * Whether the subject holds a role through a mapping, over any scope.
   * @param roles - the asserted roles.
   * @param role - the gateway role.
   * @returns whether a mapping grants it.
   */
  private holdsMappedRole(roles: readonly string[], role: string): boolean {
    return this.mappings.some(mapping => roles.includes(mapping.externalRole) && mapping.role === role)
  }
}

