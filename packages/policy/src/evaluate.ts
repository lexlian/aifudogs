// SPDX-License-Identifier: Apache-2.0
/**
 * The data-plane evaluator.
 *
 * The evaluator reads a signed policy bundle and decides requests **locally**.
 * There is no control-plane round trip on the request path: the bundle is
 * distributed ahead of time, and a data plane that cannot reach the control
 * plane keeps enforcing the last bundle it received.
 *
 * The decision is the combination the design specifies:
 *
 * 1. **RBAC is necessary.** Without a covering grant, the request is denied.
 * 2. **ABAC refines.** The ABAC layer may narrow the request further, never
 *    widen it.
 * 3. **Deny by default.** A bundle that fails to verify is not enforced; the
 *    evaluator refuses to decide rather than deciding "allow".
 */

import { verifyBundle } from '@aifudogs/gateway-plugin'
import type { BundleSigner, ConfigBundle } from '@aifudogs/gateway-plugin'
import { evaluateAbac } from './abac.ts'
import type { AbacPolicy } from './abac.ts'
import { hydratePolicy, readCompiledPolicy } from './compile.ts'
import { CasbinEvaluator } from './rbac-casbin.ts'
import { RbacEvaluator } from './rbac.ts'
import type { RbacPolicy } from './rbac.ts'
import { scopePath } from './scope.ts'
import type {
  AuthorizationDecision,
  AuthorizationEngine,
  AuthorizationEngineName,
  AuthorizationRequest,
  Scope,
} from './types.ts'

/** Which engine the evaluator uses for the RBAC half. */
export type RbacEngineName = 'in-house' | 'casbin'

/** The options the evaluator is built with. */
export interface PolicyEvaluatorOptions {
  /** Which RBAC engine to use; defaults to the in-house one. */
  readonly engine?: RbacEngineName
  /**
   * The signer the bundle is verified with.
   *
   * When a signer is supplied, an unverifiable bundle is refused: the
   * evaluator decides nothing rather than deciding "allow".
   */
  readonly signer?: BundleSigner
}

/** The reason an evaluator could not be built. */
export interface PolicyEvaluatorError {
  /** The failure reason. */
  readonly reason: string
  /** Whether the failure is fatal (the evaluator refuses to decide). */
  readonly fatal: boolean
}

/**
 * The evaluator the data plane runs.
 *
 * The evaluator is immutable: it holds a compiled bundle and the engines
 * built from it. Swapping the bundle means building a new evaluator, which
 * is what makes the swap atomic — a request is authorized against exactly
 * one bundle, never two.
 */
export class PolicyEvaluator implements AuthorizationEngine {
  /** The engine's name — the RBAC engine's name. */
  readonly name: AuthorizationEngineName

  private readonly rbac: AuthorizationEngine
  private readonly abac: AbacPolicy
  private readonly bundle: ConfigBundle
  private readonly rbacPolicy: RbacPolicy

  private constructor(bundle: ConfigBundle, rbac: AuthorizationEngine, abac: AbacPolicy, rbacPolicy: RbacPolicy) {
    this.bundle = bundle
    this.rbac = rbac
    this.abac = abac
    this.rbacPolicy = rbacPolicy
    this.name = rbac.name
  }

  /**
   * Build an evaluator from a signed bundle.
   *
   * The Casbin engine is asynchronous because Casbin's policy API is, so the
   * factory is asynchronous for both engines; the in-house one does no I/O.
   * @param bundle - the signed bundle.
   * @param options - the evaluator options.
   * @returns the evaluator.
   * @throws {Error} when the bundle does not verify or carries no policy.
   */
  static async create(bundle: ConfigBundle, options: PolicyEvaluatorOptions = {}): Promise<PolicyEvaluator> {
    if (options.signer !== undefined) {
      const verified = verifyBundle(bundle, options.signer)
      if (!verified.ok) {
        throw new Error(`the policy bundle does not verify: ${verified.reason}`)
      }
    }
    const compiled = readCompiledPolicy(bundle.config)
    if (compiled === undefined) {
      throw new Error('the bundle carries no compiled policy')
    }
    const { rbac, abac } = hydratePolicy(compiled)
    const engine = await PolicyEvaluator.buildRbac(rbac, options.engine ?? 'in-house')
    return new PolicyEvaluator(bundle, engine, abac, rbac)
  }

  /**
   * Build the RBAC half.
   * @param rbac - the RBAC policy.
   * @param engine - which engine to use.
   * @returns the engine.
   */
  private static async buildRbac(rbac: RbacPolicy, engine: RbacEngineName): Promise<AuthorizationEngine> {
    if (engine === 'casbin') return CasbinEvaluator.create(rbac)
    return new RbacEvaluator(rbac)
  }

  /**
   * The bundle the evaluator enforces.
   * @returns the bundle.
   */
  get activeBundle(): ConfigBundle {
    return this.bundle
  }

  /**
   * The generation the evaluator enforces.
   * @returns the generation id.
   */
  get generation(): string {
    return this.bundle.generation
  }

  /**
   * The deepest scope a principal is granted.
   *
   * A delegated admin's authority is where its grant says, not where its
   * account sits in the org tree: an org-level account granted `team_admin`
   * over `dept/eng/platform` administers that subtree. The deepest
   * grant is the tightest scope, so the control plane resolves a delegated
   * admin's resources against it.
   * @param principalId - the principal.
   * @param orgId - the organization.
   * @returns the deepest granted scope, or `undefined` when the principal
   *          holds no grant in the organization.
   */
  effectiveScope(principalId: string, orgId: string): Scope | undefined {
    const grants = this.rbacPolicy.grants.filter(grant =>
      grant.principalId === principalId && grant.scope.orgId === orgId)
    if (grants.length === 0) return undefined
    let deepest: Scope = grants[0]!.scope
    let deepestLength = scopePath(deepest).split('/').length
    for (const grant of grants.slice(1)) {
      const length = scopePath(grant.scope).split('/').length
      if (length > deepestLength) {
        deepest = grant.scope
        deepestLength = length
      }
    }
    return deepest
  }

  /**
   * Decide one request.
   *
   * The RBAC half runs first; a denial there is final. The ABAC half then
   * refines an allow.
   * @param request - the request.
   * @returns the decision.
   */
  authorize(request: AuthorizationRequest): AuthorizationDecision {
    const rbac = this.rbac.authorize(request)
    if (!rbac.allowed) return rbac
    const abac = evaluateAbac(request, this.abac)
    if (!abac.allowed) return abac
    return {
      allowed: true,
      reason: rbac.reason,
      engine: rbac.engine,
      ...(rbac.rule !== undefined ? { rule: rbac.rule } : {}),
    }
  }

  /**
   * Decide a **data-plane** request: the bundle narrows, it does not grant.
   *
   * The data plane's grant is the key entitlement, evaluated before this call.
   * The role catalogue no longer carries the data-plane actions (and a key's
   * principal usually has no grant at all), so requiring a covering RBAC grant
   * here would refuse every entitled request in a policed deployment. What the
   * bundle still contributes is a **refusal**: an explicit deny, or an ABAC
   * rule the request does not satisfy. Nothing in the bundle can widen what
   * the entitlement allowed.
   * @param request - the request.
   * @returns the decision: `explicit_deny`/ABAC when the bundle refuses,
   * `entitlement` otherwise.
   */
  narrow(request: AuthorizationRequest): AuthorizationDecision {
    const rbac = this.rbac.authorize(request)
    if (!rbac.allowed && rbac.reason === 'explicit_deny') return rbac
    const abac = evaluateAbac(request, this.abac)
    if (!abac.allowed) return abac
    return {
      allowed: true,
      reason: rbac.allowed ? rbac.reason : 'entitlement',
      engine: rbac.engine,
      ...(rbac.allowed && rbac.rule !== undefined ? { rule: rbac.rule } : {}),
    }
  }
}
