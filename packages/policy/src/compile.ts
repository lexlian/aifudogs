// SPDX-License-Identifier: Apache-2.0
/**
 * The policy bundle compiler.
 *
 * The control plane authors a policy; the data plane evaluates it. The two
 * must not share a wire format by accident — the bundle is the contract, so
 * it is compiled explicitly and signed.
 *
 * **Determinism.** The same policy at the same version compiles to the same
 * bytes: the generation id is a digest of the canonical payload, not a
 * timestamp. That is what makes the signature verifiable across the fleet
 * and what lets a data plane prove which policy it is enforcing.
 *
 * **The boundary.** The compiled bundle carries *rules*, not closures and not
 * object references. The data plane evaluates the rules locally; it never
 * calls the control plane to make a decision.
 */

import { createHash } from 'node:crypto'
import { BUNDLE_FORMAT_VERSION, canonicalJson } from '@aifudogs/gateway-plugin'
import type { BundleSigner, ConfigBundle } from '@aifudogs/gateway-plugin'
import { parseScopePath } from './scope.ts'
import { lintAbacRules } from './lint.ts'
import type { AbacPolicy, AbacRule } from './abac.ts'
import type { DenyRule, RbacPolicy, RoleDefinition, RoleGrant, RoleMapping } from './rbac.ts'
import { ACTIONS, RESOURCE_KINDS } from './types.ts'
import { isOperation } from './operations.ts'
import type { ActionLike, ResourceKindLike } from './types.ts'

/** The key the compiled policy lives under, inside a bundle's config. */
export const POLICY_CONFIG_KEY = 'policy'

/** The version of the compiled policy format. */
export const POLICY_FORMAT_VERSION = 1

/**
 * One policy finding, from the ABAC linter or the policy validator.
 *
 * The code is a stable, machine-readable string. The linter's codes are
 * `no_producer`, `unreachable` and `unknown_data_class`; the validator adds
 * `duplicate_role`, `unknown_role` and `invalid_scope`.
 */
export interface PolicyIssue {
  /** The rule, role, grant or mapping the finding names. */
  readonly rule: string
  /** A stable, machine-readable code. */
  readonly code: string
  /** The human-readable explanation. */
  readonly message: string
}

/**
 * A policy document the compiler refused.
 *
 * The findings are carried, not just a message: the control plane surfaces
 * them per rule so an author can fix the rule the linter named.
 */
export class PolicyCompilationError extends Error {
  /** Every finding, in document order. */
  readonly issues: readonly PolicyIssue[]

  constructor(issues: readonly PolicyIssue[]) {
    super(`the policy does not compile: ${issues.map(issue => `${issue.rule}: ${issue.message}`).join('; ')}`)
    this.name = 'PolicyCompilationError'
    this.issues = issues
  }
}

/** The authoring shape of a role, as the control plane stores it. */
export interface RoleSpec {
  /** The role's name. */
  readonly name: string
  /** The actions the role permits. */
  readonly actions: readonly ActionLike[]
  /** The resource kinds the role may act on. */
  readonly resources: readonly ResourceKindLike[]
}

/** The authoring shape of a grant, as the control plane stores it. */
export interface GrantSpec {
  /** The principal that holds the role. */
  readonly principalId: string
  /** The role. */
  readonly role: string
  /** The scope path the role is granted over. */
  readonly scope: string
}

/** The authoring shape of a deny, as the control plane stores it. */
export interface DenySpec {
  /** The principal, or `'*'`. */
  readonly principalId?: string
  /** The role, or `'*'`. */
  readonly role?: string
  /** The scope path the deny applies over. */
  readonly scope: string
  /** The actions denied. */
  readonly actions: readonly ActionLike[]
  /** The resource kinds denied. */
  readonly resources: readonly ResourceKindLike[]
}

/** The authoring shape of a role mapping (D-role-mapping). */
export interface RoleMappingSpec {
  /** The role the IdP, key, or directory asserts. */
  readonly externalRole: string
  /** The gateway role it maps to. */
  readonly role: string
  /** The scope path the mapping covers; the org when omitted. */
  readonly scope: string
}

/** The authoring shape of the whole policy. */
export interface PolicyDocument {
  /** The role catalogue. */
  readonly roles: readonly RoleSpec[]
  /** The grants. */
  readonly grants: readonly GrantSpec[]
  /** The explicit denies. */
  readonly denies: readonly DenySpec[]
  /** The ABAC rules. */
  readonly abac: readonly AbacRule[]
  /** The role mappings; absent means an asserted role grants nothing. */
  readonly roleMappings?: readonly RoleMappingSpec[]
}

/** The compiled, serializable policy. */
export interface CompiledPolicy {
  /** The format version. */
  readonly version: number
  /** The RBAC half. */
  readonly rbac: {
    readonly roles: Readonly<Record<string, { readonly actions: readonly string[]; readonly resources: readonly string[] }>>
    readonly grants: readonly { readonly principalId: string; readonly role: string; readonly scope: string }[]
    readonly denies: readonly {
      readonly principalId?: string
      readonly role?: string
      readonly scope: string
      readonly actions: readonly string[]
      readonly resources: readonly string[]
    }[]
    /** The role mappings; absent in a bundle compiled before D-role-mapping. */
    readonly roleMappings?: readonly {
      readonly externalRole: string
      readonly role: string
      readonly scope: string
    }[]
  }
  /** The ABAC half. */
  readonly abac: { readonly rules: readonly AbacRule[] }
}

/**
 * Whether a policy rule names a known action.
 *
 * A rule may name a console action or a data-plane operation: the two
 * vocabularies are separate authorities but one rule language, and an
 * ABAC rule narrows a data-plane call by its operation name.
 * @param action - the action or operation name.
 * @returns whether it is in either vocabulary.
 */
function isKnownAction(action: string): boolean {
  return (ACTIONS as readonly string[]).includes(action) || isOperation(action)
}

/**
 * Validate a policy document before it is compiled or written.
 *
 * The compiler, the authoring routes and the bundle reader all use this: a
 * rule that names an unknown role, an unknown action or a malformed scope is
 * refused with the rule that carries it, rather than being dropped silently
 * when the data plane hydrates the bundle.
 * @param document - the authoring shape.
 * @returns every finding, in document order.
 */
export function validatePolicy(document: PolicyDocument): readonly PolicyIssue[] {
  const issues: PolicyIssue[] = [...lintAbacRules(document.abac)]
  const roles = new Set<string>()
  for (const role of document.roles) {
    if (roles.has(role.name)) {
      issues.push({
        rule: `role:${role.name}`,
        code: 'duplicate_role',
        message: `the role "${role.name}" is declared more than once`,
      })
    }
    roles.add(role.name)
    for (const action of role.actions) {
      if (action !== '*' && !isKnownAction(action)) {
        issues.push({
          rule: `role:${role.name}`,
          code: 'unknown_action',
          message: `the role names the unknown action "${action}"`,
        })
      }
    }
    for (const kind of role.resources) {
      if (kind !== '*' && !(RESOURCE_KINDS as readonly string[]).includes(kind)) {
        issues.push({
          rule: `role:${role.name}`,
          code: 'unknown_resource',
          message: `the role names the unknown resource kind "${kind}"`,
        })
      }
    }
  }
  for (const grant of document.grants) {
    if (!roles.has(grant.role)) {
      issues.push({
        rule: `grant:${grant.principalId}`,
        code: 'unknown_role',
        message: `the grant names the unknown role "${grant.role}"`,
      })
    }
    if (parseScopePath(grant.scope) === undefined) {
      issues.push({
        rule: `grant:${grant.principalId}`,
        code: 'invalid_scope',
        message: `the grant names the malformed scope "${grant.scope}"`,
      })
    }
  }
  for (const deny of document.denies) {
    if (deny.role !== undefined && deny.role !== '*' && !roles.has(deny.role)) {
      issues.push({
        rule: `deny:${deny.scope}`,
        code: 'unknown_role',
        message: `the deny names the unknown role "${deny.role}"`,
      })
    }
    if (parseScopePath(deny.scope) === undefined) {
      issues.push({
        rule: `deny:${deny.scope}`,
        code: 'invalid_scope',
        message: `the deny names the malformed scope "${deny.scope}"`,
      })
    }
    for (const action of deny.actions) {
      if (action !== '*' && !isKnownAction(action)) {
        issues.push({
          rule: `deny:${deny.scope}`,
          code: 'unknown_action',
          message: `the deny names the unknown action "${action}"`,
        })
      }
    }
    for (const kind of deny.resources) {
      if (kind !== '*' && !(RESOURCE_KINDS as readonly string[]).includes(kind)) {
        issues.push({
          rule: `deny:${deny.scope}`,
          code: 'unknown_resource',
          message: `the deny names the unknown resource kind "${kind}"`,
        })
      }
    }
  }
  for (const mapping of document.roleMappings ?? []) {
    if (!roles.has(mapping.role)) {
      issues.push({
        rule: mapping.externalRole,
        code: 'unknown_role',
        message: `the role mapping names the unknown gateway role "${mapping.role}"`,
      })
    }
    if (parseScopePath(mapping.scope) === undefined) {
      issues.push({
        rule: mapping.externalRole,
        code: 'invalid_scope',
        message: `the role mapping names the malformed scope "${mapping.scope}"`,
      })
    }
  }
  return issues
}

/**
 * Compile a policy document into its serializable form.
 * @param document - the authoring shape.
 * @returns the compiled policy.
 * @throws {PolicyCompilationError} when the document does not validate.
 */
export function compilePolicy(document: PolicyDocument): CompiledPolicy {
  // A rule that cannot fire, names an
  // unknown role, or carries a malformed scope is refused with the document,
  // never dropped later. The same validator runs at the authoring route.
  const issues = validatePolicy(document)
  if (issues.length > 0) {
    throw new PolicyCompilationError(issues)
  }
  const roles: Record<string, { actions: readonly string[]; resources: readonly string[] }> = {}
  for (const role of [...document.roles].sort((left, right) => (left.name < right.name ? -1 : 1))) {
    roles[role.name] = {
      actions: [...role.actions].sort(),
      resources: [...role.resources].sort(),
    }
  }
  const grants = [...document.grants]
    .map(grant => ({ principalId: grant.principalId, role: grant.role, scope: grant.scope }))
    .sort((left, right) => {
      const byPrincipal = left.principalId < right.principalId ? -1 : left.principalId > right.principalId ? 1 : 0
      if (byPrincipal !== 0) return byPrincipal
      const byRole = left.role < right.role ? -1 : left.role > right.role ? 1 : 0
      if (byRole !== 0) return byRole
      return left.scope < right.scope ? -1 : left.scope > right.scope ? 1 : 0
    })
  const denies = [...document.denies]
    .map(deny => ({
      ...(deny.principalId !== undefined ? { principalId: deny.principalId } : {}),
      ...(deny.role !== undefined ? { role: deny.role } : {}),
      scope: deny.scope,
      actions: [...deny.actions].sort(),
      resources: [...deny.resources].sort(),
    }))
    .sort((left, right) => (left.scope < right.scope ? -1 : left.scope > right.scope ? 1 : 0))
  const rules = [...document.abac]
    .map(rule => ({
      id: rule.id,
      effect: rule.effect,
      when: rule.when,
      ...(rule.actions !== undefined ? { actions: [...rule.actions].sort() } : {}),
      ...(rule.exclusive === true ? { exclusive: true } : {}),
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  const roleMappings = [...(document.roleMappings ?? [])]
    .map(mapping => ({ externalRole: mapping.externalRole, role: mapping.role, scope: mapping.scope }))
    .sort((left, right) => {
      const byExternal = left.externalRole < right.externalRole ? -1 : left.externalRole > right.externalRole ? 1 : 0
      if (byExternal !== 0) return byExternal
      const byRole = left.role < right.role ? -1 : left.role > right.role ? 1 : 0
      if (byRole !== 0) return byRole
      return left.scope < right.scope ? -1 : left.scope > right.scope ? 1 : 0
    })
  return {
    version: POLICY_FORMAT_VERSION,
    rbac: { roles, grants, denies, ...(roleMappings.length > 0 ? { roleMappings } : {}) },
    abac: { rules },
  }
}

/** The options a compilation carries. */
export interface CompilePolicyOptions {
  /** When the policy was compiled; defaults to now. */
  readonly compiledAt?: string
  /**
   * Extra authenticated configuration carried in the same bundle.
   *
   * D40 puts the control plane's key records here, so a key change and a
   * policy change share one generation, one signature, and one stream. The
   * policy key always wins if a caller names it.
   */
  readonly extraConfig?: Readonly<Record<string, unknown>>
}

/**
 * Compile a policy bundle.
 *
 * The generation is a digest of the canonical payload, so the same policy at
 * the same version always produces the same generation id.
 *
 * **The inner signature is optional.** Bundle mode
 * authenticates the enclosing gateway config envelope, so the control plane
 * compiles with `signer` omitted and the bundle carries `signature: ''`. The
 * HMAC path stays for a legacy consumer that still verifies one.
 * @param version - the policy version.
 * @param document - the authoring shape.
 * @param signer - the signer; omitted compiles an unsigned bundle.
 * @param options - the compilation options.
 * @returns the bundle.
 */
export function compilePolicyBundle(
  version: number,
  document: PolicyDocument,
  signer?: BundleSigner,
  options: CompilePolicyOptions = {},
): ConfigBundle {
  const compiled = compilePolicy(document)
  const config = { ...options.extraConfig, [POLICY_CONFIG_KEY]: compiled }
  const payload = canonicalJson({
    version,
    config,
    compiledAt: options.compiledAt ?? new Date().toISOString(),
  })
  const digest = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  const unsigned = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    version,
    generation: `gen_${version}_${digest}`,
    config,
    compiledAt: options.compiledAt ?? new Date().toISOString(),
  }
  return { ...unsigned, signature: signer === undefined ? '' : signer.sign(canonicalJson(unsigned)) }
}

/**
 * Read a compiled policy back out of a bundle's config.
 * @param config - the bundle's config.
 * @returns the compiled policy, or `undefined` when the config carries none.
 */
export function readCompiledPolicy(config: Readonly<Record<string, unknown>>): CompiledPolicy | undefined {
  const raw = config[POLICY_CONFIG_KEY]
  if (typeof raw !== 'object' || raw === null) return undefined
  const policy = raw as CompiledPolicy
  if (policy.version !== POLICY_FORMAT_VERSION) return undefined
  const rbac = policy.rbac
  if (typeof rbac !== 'object' || rbac === null || Array.isArray(rbac)) return undefined
  if (typeof rbac.roles !== 'object' || rbac.roles === null || Array.isArray(rbac.roles)) return undefined
  for (const definition of Object.values(rbac.roles)) {
    if (typeof definition !== 'object' || definition === null) return undefined
    if (!isStringArray(definition.actions) || !isStringArray(definition.resources)) return undefined
  }
  if (!Array.isArray(rbac.grants)
    || !rbac.grants.every(grant => isObject(grant)
      && typeof grant.principalId === 'string'
      && typeof grant.role === 'string'
      && typeof grant.scope === 'string')) return undefined
  if (!Array.isArray(rbac.denies)
    || !rbac.denies.every(deny => isObject(deny)
      && typeof deny.scope === 'string'
      && isStringArray(deny.actions)
      && isStringArray(deny.resources)
      && (deny.principalId === undefined || typeof deny.principalId === 'string')
      && (deny.role === undefined || typeof deny.role === 'string'))) return undefined
  if (rbac.roleMappings !== undefined
    && (!Array.isArray(rbac.roleMappings)
      || !rbac.roleMappings.every(mapping => isObject(mapping)
        && typeof mapping.externalRole === 'string'
        && typeof mapping.role === 'string'
        && typeof mapping.scope === 'string'))) return undefined
  if (typeof policy.abac !== 'object' || policy.abac === null || Array.isArray(policy.abac)) return undefined
  if (!Array.isArray(policy.abac.rules)) return undefined
  return policy
}

/** Whether a value is a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is an array of strings. */
function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

/**
 * Turn a compiled policy back into the evaluators' shapes.
 *
 * The compiled document is validated by {@link readCompiledPolicy} and by the
 * compiler, so a malformed scope here is a producer bug. It is refused rather
 * than skipped: a bundle whose rules silently disappear is a different policy
 * from the one that was signed and audited.
 * @param compiled - the compiled policy.
 * @returns the RBAC and ABAC halves.
 * @throws {PolicyCompilationError} when a scope in the document does not parse.
 */
export function hydratePolicy(compiled: CompiledPolicy): { rbac: RbacPolicy; abac: AbacPolicy } {
  const roles: Record<string, RoleDefinition> = {}
  for (const [name, definition] of Object.entries(compiled.rbac.roles)) {
    roles[name] = {
      name,
      actions: definition.actions as readonly ActionLike[],
      resources: definition.resources as readonly ResourceKindLike[],
    }
  }
  const grants: RoleGrant[] = []
  for (const grant of compiled.rbac.grants) {
    const scope = parseScopePath(grant.scope)
    if (scope === undefined) {
      throw new PolicyCompilationError([{
        rule: `grant:${grant.principalId}`,
        code: 'invalid_scope',
        message: `the compiled grant names the malformed scope "${grant.scope}"`,
      }])
    }
    grants.push({ principalId: grant.principalId, role: grant.role, scope })
  }
  const denies: DenyRule[] = []
  for (const deny of compiled.rbac.denies) {
    const scope = parseScopePath(deny.scope)
    if (scope === undefined) {
      throw new PolicyCompilationError([{
        rule: `deny:${deny.scope}`,
        code: 'invalid_scope',
        message: `the compiled deny names the malformed scope "${deny.scope}"`,
      }])
    }
    denies.push({
      ...(deny.principalId !== undefined ? { principalId: deny.principalId } : {}),
      ...(deny.role !== undefined ? { role: deny.role } : {}),
      scope,
      actions: deny.actions as readonly ActionLike[],
      resources: deny.resources as readonly ResourceKindLike[],
    })
  }
  const mappings: RoleMapping[] = []
  for (const mapping of compiled.rbac.roleMappings ?? []) {
    const scope = parseScopePath(mapping.scope)
    if (scope === undefined) {
      throw new PolicyCompilationError([{
        rule: mapping.externalRole,
        code: 'invalid_scope',
        message: `the compiled role mapping names the malformed scope "${mapping.scope}"`,
      }])
    }
    mappings.push({ externalRole: mapping.externalRole, role: mapping.role, scope })
  }
  const rules: AbacRule[] = [...compiled.abac.rules]
  return {
    rbac: { roles, grants, denies, ...(mappings.length > 0 ? { mappings } : {}) },
    abac: { rules },
  }
}

