// SPDX-License-Identifier: Apache-2.0
/**
 * The Casbin-backed adapter.
 *
 * The in-house evaluator is the default engine; this is the interchangeable
 * second implementation, for a deployment that wants Casbin's model and
 * policy tooling (or Cedar behind the same interface).
 *
 * **Why the grants are materialised.** Casbin's role manager binds a role to
 * a *domain*, not to a subtree: `g(alice, team_admin, team/platform)` does
 * not cover `team/platform/gateway`, and its domain matching cannot
 * express "a prefix of the request's scope". The gateway's delegation
 * semantics are exactly that, so the adapter materialises each grant into
 * Casbin policy rows and expresses the subtree relation as a custom matcher
 * function.
 *
 * **The decision still comes from Casbin.** The rows, the matcher, and the
 * deny-override effect are Casbin's. The adapter contributes the row
 * materialisation and two functions:
 *
 * - `tokenMatch` — whether the subject holds the grant (or is covered by the
 *   deny) the row describes.
 * - `scopeMatch` — whether the request's scope falls under the row's scope.
 *
 * A property test asserts that this engine and the in-house evaluator reach
 * the same verdict on the same corpus.
 */

import { newEnforcer, newModel } from 'casbin'
import type { Enforcer } from 'casbin'
import { scopePath } from './scope.ts'
import type { DenyRule, RbacPolicy, RoleDefinition, RoleGrant, RoleMapping } from './rbac.ts'
import { ANY, decidingGrant, decidingMappedRole, denialReason } from './rbac.ts'
import type { AuthorizationDecision, AuthorizationEngine, AuthorizationRequest } from './types.ts'

/** The Casbin model the adapter enforces with. */
export const CASBIN_MODEL = `
[request_definition]
r = tokens, dom, act, obj

[policy_definition]
p = sub, dom, act, obj, eft

[policy_effect]
e = some(where (p.eft == allow)) && !some(where (p.eft == deny))

[matchers]
m = tokenMatch(r.tokens, p.sub) && scopeMatch(r.dom, p.dom) && (p.act == "*" || r.act == p.act) && (p.obj == "*" || r.obj == p.obj)
`

/** The token prefix of an allow row. */
const GRANT_TOKEN = 'g:'

/** The token prefix of a role-mapping row (D-role-mapping). */
const MAPPING_TOKEN = 'm:'

/** The token prefix of a deny row bound to one principal. */
const DENY_TOKEN = 'd:'

/** The token of a deny row that applies to every principal. */
const DENY_ANY_TOKEN = 'd:*'

/** The materialised policy the adapter enforces. */
interface MaterialisedPolicy {
  /** The Casbin enforcer. */
  readonly enforcer: Enforcer
  /** The role catalogue, for the shared allow/deny taxonomy. */
  readonly roles: Readonly<Record<string, RoleDefinition>>
  /** The grants, in the order their tokens were minted. */
  readonly grants: readonly RoleGrant[]
  /** The denies, in the order their tokens were minted. */
  readonly denies: readonly DenyRule[]
  /** The role mappings, in the order their tokens were minted. */
  readonly mappings: readonly RoleMapping[]
}

/**
 * Expand a list that may contain the wildcard into the rows it stands for.
 * @param values - the list.
 * @returns the expansion.
 */
function expand(values: readonly string[]): readonly string[] {
  return values.includes(ANY) ? [ANY] : [...values]
}

/**
 * Materialise a policy into Casbin rows.
 * @param policy - the RBAC policy.
 * @returns the enforcer and the grant/deny orderings.
 */
async function materialise(policy: RbacPolicy): Promise<MaterialisedPolicy> {
  const enforcer = await newEnforcer(newModel(CASBIN_MODEL))
  await enforcer.addFunction('tokenMatch', (tokens: unknown, subject: unknown) => {
    const wanted = String(subject)
    if (wanted === ANY) return true
    return String(tokens).split(',').includes(wanted)
  })
  await enforcer.addFunction('scopeMatch', (scope: unknown, pattern: unknown) => {
    const request = String(scope)
    const grant = String(pattern)
    return request === grant || request.startsWith(`${grant}/`)
  })

  const grants = policy.grants ?? []
  for (const [index, grant] of grants.entries()) {
    const role = policy.roles[grant.role]
    if (role === undefined) continue
    const token = `${GRANT_TOKEN}${index}`
    for (const action of expand(role.actions as readonly string[])) {
      for (const resource of expand(role.resources as readonly string[])) {
        await enforcer.addPolicy(token, scopePath(grant.scope), action, resource, 'allow')
      }
    }
  }

  // D-role-mapping: an asserted role is materialised as a row over the
  // mapping's scope. The subject's roles decide which rows are tokens.
  const mappings = policy.mappings ?? []
  for (const [index, mapping] of mappings.entries()) {
    const role = policy.roles[mapping.role]
    if (role === undefined) continue
    const token = `${MAPPING_TOKEN}${index}`
    for (const action of expand(role.actions as readonly string[])) {
      for (const resource of expand(role.resources as readonly string[])) {
        await enforcer.addPolicy(token, scopePath(mapping.scope), action, resource, 'allow')
      }
    }
  }

  const denies = policy.denies ?? []
  for (const [index, deny] of denies.entries()) {
    const token = deny.principalId === ANY ? DENY_ANY_TOKEN : `${DENY_TOKEN}${index}`
    for (const action of expand(deny.actions as readonly string[])) {
      for (const resource of expand(deny.resources as readonly string[])) {
        await enforcer.addPolicy(token, scopePath(deny.scope), action, resource, 'deny')
      }
    }
  }

  return { enforcer, roles: policy.roles, grants, denies, mappings }
}

/**
 * The Casbin-backed engine.
 *
 * Construction is asynchronous because Casbin's policy API is; evaluation is
 * synchronous, because the data plane's hot path cannot await.
 */
export class CasbinEvaluator implements AuthorizationEngine {
  /** The engine's name. */
  readonly name = 'casbin' as const

  private readonly policy: MaterialisedPolicy

  private constructor(policy: MaterialisedPolicy) {
    this.policy = policy
  }

  /**
   * Build the engine.
   * @param policy - the RBAC policy.
   * @returns the engine.
   */
  static async create(policy: RbacPolicy): Promise<CasbinEvaluator> {
    const materialised = await materialise(policy)
    return new CasbinEvaluator(materialised)
  }

  /**
   * Decide one request.
   * @param request - the request.
   * @returns the decision.
   */
  authorize(request: AuthorizationRequest): AuthorizationDecision {
    const tokens = this.tokensFor(request.subject.principalId, request.subject.roles)
    const scope = scopePath(request.resource.scope)
    // Casbin's explanation is the single policy rule that decided, as a flat
    // array: `[subject, scope, action, resource, effect]`.
    const [allowed, matched] = this.policy.enforcer.enforceExSync(
      tokens.join(','),
      scope,
      request.action,
      request.resource.kind,
    )
    const effect = matched[matched.length - 1]

    if (!allowed && effect === 'deny') {
      return { allowed: false, reason: 'explicit_deny', engine: this.name, rule: this.denyName(matched[0]!) }
    }
    if (allowed) {
      // Name the deciding authority with the same precedence as the in-house
      // engine: a direct grant wins over a mapped asserted role, so the audit
      // reason and rule do not depend on Casbin's row order.
      const granted = decidingGrant(
        this.policy,
        request.subject.principalId,
        request.action,
        request.resource.kind,
        request.resource.scope,
      )
      if (granted !== undefined) {
        return { allowed: true, reason: 'role_grant', engine: this.name, rule: granted }
      }
      const mapped = decidingMappedRole(
        this.policy,
        request.subject.roles,
        request.action,
        request.resource.kind,
        request.resource.scope,
      )
      return {
        allowed: true,
        reason: 'role_mapping',
        engine: this.name,
        rule: mapped ?? this.mappingRole(matched[0]!),
      }
    }
    // Denied, with no deny row matching. The reason is derived by the same
    // function the in-house engine uses: the decision came from Casbin, but a
    // caller reading the reason should not have to know which engine produced
    // it.
    const denial = denialReason(
      this.policy.grants,
      this.policy.mappings,
      request.subject.principalId,
      request.subject.roles,
      request.resource.scope,
    )
    return { allowed: false, reason: denial.reason, engine: this.name }
  }

  /**
   * The tokens the subject carries: the grants it holds and the denies that
   * cover it.
   *
   * The principal and role conditions of a deny are subject-dependent, so
   * they are resolved here; the scope, action and resource conditions are
   * request-dependent and stay with the matcher.
   * @param principalId - the principal.
   * @returns the tokens.
   */
  private tokensFor(principalId: string, roles: readonly string[]): string[] {
    const tokens: string[] = []
    for (const [index, grant] of this.policy.grants.entries()) {
      if (grant.principalId === principalId) tokens.push(`${GRANT_TOKEN}${index}`)
    }
    const mappings = this.policy.mappings ?? []
    for (const [index, mapping] of mappings.entries()) {
      if (roles.includes(mapping.externalRole)) tokens.push(`${MAPPING_TOKEN}${index}`)
    }
    for (const [index, deny] of this.policy.denies.entries()) {
      const principalMatches = deny.principalId === undefined || deny.principalId === ANY || deny.principalId === principalId
      if (!principalMatches) continue
      const roleMatches = deny.role === undefined || deny.role === ANY
        || this.holdsRole(principalId, deny.role)
        || mappings.some(mapping => roles.includes(mapping.externalRole) && mapping.role === deny.role)
      if (!roleMatches) continue
      tokens.push(deny.principalId === ANY ? DENY_ANY_TOKEN : `${DENY_TOKEN}${index}`)
    }
    return tokens
  }

  /**
   * Whether a principal holds a role over any scope.
   * @param principalId - the principal.
   * @param role - the role.
   * @returns whether the grant exists.
   */
  private holdsRole(principalId: string, role: string): boolean {
    return this.policy.grants.some(grant => grant.principalId === principalId && grant.role === role)
  }

  /**
   * The gateway role a mapping token names.
   * @param token - the policy row's subject.
   * @returns the role name.
   */
  private mappingRole(token: string): string {
    if (!token.startsWith(MAPPING_TOKEN)) return token
    const index = Number(token.slice(MAPPING_TOKEN.length))
    const mapping = this.policy.mappings[index]
    return mapping === undefined ? token : mapping.role
  }

  /**
   * A readable name for a deny row.
   * @param token - the policy row's subject.
   * @returns the deny's role, when it named one.
   */
  private denyName(token: string): string {
    if (token === DENY_ANY_TOKEN) return 'deny:*'
    if (!token.startsWith(DENY_TOKEN)) return token
    const index = Number(token.slice(DENY_TOKEN.length))
    const deny = this.policy.denies[index]
    return deny?.role ?? 'deny'
  }
}
