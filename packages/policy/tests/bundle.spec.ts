import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import {
  CasbinEvaluator,
  DEFAULT_ROLES,
  PolicyEvaluator,
  RbacEvaluator,
  compilePolicy,
  compilePolicyBundle,
  createDataPlaneAuthorizer,
  hydratePolicy,
  readCompiledPolicy,
} from '@aifudogs/gateway-policy'
import type {
  AuthorizationRequest,
  PolicyDocument,
  RbacPolicy,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'

const signer = createHmacSigner('test-secret')

/** A scope. */
function scope(overrides: Partial<Scope> = {}): Scope {
  return { orgId: 'acme', ...overrides }
}

/** A subject. */
function subject(overrides: Partial<Subject> = {}): Subject {
  return {
    principalId: 'user-1',
    principalType: 'user',
    scope: scope(),
    roles: [],
    attributes: {},
    ...overrides,
  }
}

/** A request. */
function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    subject: subject(),
    action: 'chat:complete',
    resource: { kind: 'model', id: 'gpt-5', scope: scope(), attributes: {} },
    context: { at: new Date('2026-06-01T12:00:00.000Z') },
    ...overrides,
  }
}

/** The authoring document the control plane would store. */
function document(overrides: Partial<PolicyDocument> = {}): PolicyDocument {
  return {
    // Model groups v2: no default role grants a data-plane operation. These
    // cases test the evaluator, so the suite declares its own model role.
    roles: Object.values({
      ...DEFAULT_ROLES,
      agent: { name: 'agent', actions: ['chat:complete'], resources: ['*'] },
    }).map(role => ({
      name: role.name,
      actions: role.actions,
      resources: role.resources,
    })),
    grants: [
      { principalId: 'user-1', role: 'agent', scope: 'acme' },
      { principalId: 'user-1', role: 'viewer', scope: 'acme/eng/platform' },
      { principalId: 'user-2', role: 'admin', scope: 'acme' },
    ],
    denies: [
      {
        principalId: 'user-1',
        scope: 'acme/legal',
        actions: ['chat:complete'],
        resources: ['model'],
      },
    ],
    abac: [
      {
        id: 'no-images',
        effect: 'forbid',
        when: { model: { prefix: 'legal-image' } },
        actions: ['chat:complete'],
      },
    ],
    ...overrides,
  }
}

describe('the policy bundle compiler', () => {
  it('is deterministic for a given policy and version', () => {
    const first = compilePolicyBundle(7, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    const second = compilePolicyBundle(7, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    expect(first.generation).toBe(second.generation)
    expect(first.signature).toBe(second.signature)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
  })

  it('produces a different generation for a different policy', () => {
    const first = compilePolicyBundle(7, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    const second = compilePolicyBundle(7, document({ denies: [] }), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    expect(first.generation).not.toBe(second.generation)
  })

  it('round-trips through the compiled form', () => {
    const compiled = compilePolicy(document())
    expect(readCompiledPolicy({ policy: compiled })).toEqual(compiled)
    const hydrated = hydratePolicy(compiled)
    expect(hydrated.rbac.grants).toHaveLength(3)
    expect(hydrated.rbac.grants[1]?.scope).toEqual({
      orgId: 'acme',
      orgUnitId: 'platform',
      path: 'acme/eng/platform',
    })
    expect(hydrated.abac.rules).toHaveLength(1)
  })

  it('refuses a bundle that does not carry a policy', () => {
    expect(readCompiledPolicy({})).toBeUndefined()
  })

  it('compiles an unsigned bundle for bundle mode when no signer is given', async () => {
    // Six-key config design §3: the gateway config envelope is the only
    // distributed signature, so the inner policy bundle carries no HMAC.
    const bundle = compilePolicyBundle(9, document(), undefined, { compiledAt: '2026-06-01T00:00:00.000Z' })
    expect(bundle.signature).toBe('')
    expect(bundle.version).toBe(9)
    expect(bundle.generation).toMatch(/^gen_9_/)
    // Verification without a signer is the bundle-mode path; the compiled
    // policy is still read and hydrated.
    const evaluator = await PolicyEvaluator.create(bundle)
    expect(evaluator.authorize(request()).allowed).toBe(true)
    // A signed bundle from the legacy path is unchanged.
    const signed = compilePolicyBundle(9, document(), signer, { compiledAt: '2026-06-01T00:00:00.000Z' })
    expect(signed.generation).toBe(bundle.generation)
    expect(signed.signature.length).toBeGreaterThan(0)
  })
})

describe('the data-plane evaluator', () => {
  it('refuses a bundle that does not verify', async () => {
    const bundle = compilePolicyBundle(1, document(), signer)
    const tampered = { ...bundle, config: { policy: { version: 1 } } }
    await expect(PolicyEvaluator.create(tampered, { signer })).rejects.toThrow(/does not verify/)
  })

  it('allows a request a role permits', async () => {
    const bundle = compilePolicyBundle(1, document(), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    expect(evaluator.authorize(request()).allowed).toBe(true)
  })

  it('denies a request no grant covers', async () => {
    const bundle = compilePolicyBundle(1, document(), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    const decision = evaluator.authorize(request({ subject: subject({ principalId: 'stranger' }) }))
    expect(decision.allowed).toBe(false)
  })

  it('lets the ABAC layer narrow an RBAC allow', async () => {
    const bundle = compilePolicyBundle(1, document(), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    const decision = evaluator.authorize(request({
      context: { at: new Date('2026-06-01T12:00:00.000Z'), model: 'legal-image-v2' },
    }))
    expect(decision.allowed).toBe(false)
    expect(decision.rule).toBe('no-images')
  })

  it('never lets the ABAC layer widen an RBAC denial', async () => {
    const bundle = compilePolicyBundle(1, document({
      abac: [{
        id: 'permit-all',
        effect: 'permit',
        when: {},
        actions: ['chat:complete'],
      }],
    }), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    const decision = evaluator.authorize(request({ subject: subject({ principalId: 'stranger' }) }))
    expect(decision.allowed).toBe(false)
  })

  it('reports the generation it enforces', async () => {
    const bundle = compilePolicyBundle(3, document(), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    expect(evaluator.generation).toBe(bundle.generation)
  })
})

describe('the data-plane authorizer', () => {
  /** The authorizer the HTTP server's `authorize` option takes. */
  async function authorizer() {
    const bundle = compilePolicyBundle(1, document(), signer)
    const evaluator = await PolicyEvaluator.create(bundle, { signer })
    return createDataPlaneAuthorizer(evaluator, { now: () => new Date('2026-06-01T12:00:00.000Z') })
  }

  it('permits a request the policy allows', async () => {
    const authorize = await authorizer()
    const decision = authorize({
      principal: { tenant: 'acme', keyId: 'k1', principalId: 'user-1', roles: [] },
      tenant: 'acme',
      action: 'chat:complete',
      model: 'gpt-5',
      requestId: 'r1',
    })
    expect(decision.allowed).toBe(true)
  })

  it('does not require a role grant: the key entitlement is the grant', async () => {
    // Before model groups the bundle's RBAC was the data-plane authority. It is
    // not any more: a key's principal usually has no grant at all, and a policed
    // deployment must not refuse an entitled request because of that.
    const authorize = await authorizer()
    const decision = authorize({
      principal: { tenant: 'acme', keyId: 'k1', principalId: 'stranger', roles: [] },
      tenant: 'acme',
      action: 'chat:complete',
      model: 'gpt-5',
      requestId: 'r1',
    })
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('entitlement')
  })

  it('still refuses a request an explicit deny names', async () => {
    const authorize = await authorizer()
    const decision = authorize({
      principal: { tenant: 'acme', keyId: 'k1', principalId: 'user-1', roles: [], path: 'acme/legal' },
      tenant: 'acme',
      action: 'chat:complete',
      model: 'gpt-5',
      requestId: 'r1',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('explicit_deny')
  })

  it('denies a malformed model id before the policy runs', async () => {
    const authorize = await authorizer()
    const decision = authorize({
      principal: { tenant: 'acme', keyId: 'k1', principalId: 'user-1', roles: [] },
      tenant: 'acme',
      action: 'chat:complete',
      model: '__proto__',
      requestId: 'r1',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('invalid_resource')
  })

  it('matches the ABAC model rule', async () => {
    const authorize = await authorizer()
    const decision = authorize({
      principal: { tenant: 'acme', keyId: 'k1', principalId: 'user-1', roles: [] },
      tenant: 'acme',
      action: 'chat:complete',
      model: 'legal-image-v2',
      requestId: 'r1',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('abac_forbidden')
  })
})

describe('the Casbin adapter', () => {
  /** The RBAC policy the two engines evaluate. */
  const policy: RbacPolicy = {
    roles: DEFAULT_ROLES,
    grants: [
      { principalId: 'user-1', role: 'agent', scope: scope() },
      { principalId: 'user-1', role: 'viewer', scope: scope({ departmentId: 'eng', teamId: 'platform' }) },
      { principalId: 'user-2', role: 'admin', scope: scope() },
      { principalId: 'user-3', role: 'auditor', scope: scope({ departmentId: 'legal' }) },
    ],
    denies: [
      { principalId: 'user-1', scope: scope({ departmentId: 'legal' }), actions: ['chat:complete'], resources: ['model'] },
      { principalId: '*', scope: scope({ departmentId: 'restricted' }), actions: ['*'], resources: ['*'] },
      { role: 'auditor', scope: scope({ departmentId: 'legal' }), actions: ['key:issue'], resources: ['key'] },
    ],
    // D-role-mapping: an asserted role becomes authority only through a
    // mapping. `billing_viewer` permits none of the corpus's actions, so the
    // mapping exercises the denial taxonomy rather than the allow branch;
    // `contractor` has no mapping at all.
    mappings: [
      { externalRole: 'ai-billing', role: 'billing_viewer', scope: scope({ departmentId: 'eng' }) },
      // This mapping permits every corpus action, so the corpus exercises the
      // successful mapping branch as well as the denial taxonomy.
      { externalRole: 'ai-admin', role: 'admin', scope: scope() },
    ],
  }

  /** The asserted roles the corpus varies over. */
  const roleSets: readonly (readonly string[])[] = [
    [],
    ['ai-billing'],
    ['ai-admin'],
    ['contractor'],
    ['ai-billing', 'contractor'],
  ]

  /** The corpus both engines are compared over. */
  function corpus(): AuthorizationRequest[] {
    const principals = ['user-1', 'user-2', 'user-3', 'stranger']
    const scopes: Scope[] = [
      scope(),
      scope({ departmentId: 'eng' }),
      scope({ departmentId: 'eng', teamId: 'platform' }),
      scope({ departmentId: 'eng', teamId: 'platform', projectId: 'gateway' }),
      scope({ departmentId: 'legal' }),
      scope({ departmentId: 'restricted' }),
      scope({ departmentId: 'sales' }),
    ]
    const actions = ['chat:complete', 'key:issue', 'audit:read', 'org:write'] as const
    const kinds = ['model', 'key', 'audit'] as const
    const requests: AuthorizationRequest[] = []
    for (const principalId of principals) {
      for (const roles of roleSets) {
        for (const resourceScope of scopes) {
          for (const action of actions) {
            for (const kind of kinds) {
              requests.push(request({
                subject: subject({ principalId, roles }),
                action,
                resource: { kind, id: 'r1', scope: resourceScope, attributes: {} },
              }))
            }
          }
        }
      }
    }
    return requests
  }

  it('agrees with the in-house evaluator on every request in the corpus', async () => {
    const inHouse = new RbacEvaluator(policy)
    const casbin = await CasbinEvaluator.create(policy)
    const requests = corpus()
    expect(requests.length).toBeGreaterThan(100)
    // The corpus must actually exercise the mapping branches, or the parity
    // property passes without comparing the taxonomy it was extended for.
    const inHouseReasons = new Set(requests.map(entry => inHouse.authorize(entry).reason))
    expect(inHouseReasons).toContain('unmapped_role')
    expect(inHouseReasons).toContain('no_covering_grant')
    expect(inHouseReasons).toContain('role_mapping')
    for (const entry of requests) {
      const expected = inHouse.authorize(entry)
      const actual = casbin.authorize(entry)
      expect(
        { allowed: actual.allowed, reason: actual.reason },
        `subject=${entry.subject.principalId} scope=${entry.resource.scope.departmentId ?? 'org'} action=${entry.action} kind=${entry.resource.kind}`,
      ).toEqual({ allowed: expected.allowed, reason: expected.reason })
    }
  })

  it('agrees on which grant decided', async () => {
    const inHouse = new RbacEvaluator(policy)
    const casbin = await CasbinEvaluator.create(policy)
    for (const entry of corpus()) {
      const expected = inHouse.authorize(entry)
      const actual = casbin.authorize(entry)
      if (expected.allowed) expect(actual.rule).toBe(expected.rule)
    }
  })
})
