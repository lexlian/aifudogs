import { describe, expect, it } from 'vitest'
import { DEFAULT_ROLES, RbacEvaluator } from '@aifudogs/gateway-policy'
import type {
  AuthorizationRequest,
  RbacPolicy,
  Resource,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'

/** A scope under the organization. */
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

/** A resource. */
function resource(overrides: Partial<Resource> = {}): Resource {
  return {
    kind: 'model',
    id: 'gpt-5',
    scope: scope(),
    attributes: {},
    ...overrides,
  }
}

/** A request. */
function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    subject: subject(),
    action: 'chat:complete',
    resource: resource(),
    context: { at: new Date('2026-06-01T12:00:00.000Z') },
    ...overrides,
  }
}

/** A policy over the default role catalogue. */
function policy(overrides: Partial<RbacPolicy> = {}): RbacPolicy {
  return {
    // Model groups v2: no default role grants a data-plane operation, so a
    // deployment that wants one declares its own role. These cases test the
    // evaluator, not the shipped catalogue, so the role is local to the suite.
    roles: {
      ...DEFAULT_ROLES,
      agent: { name: 'agent', actions: ['chat:complete'], resources: ['*'] },
    },
    grants: [],
    denies: [],
    ...overrides,
  }
}

describe('the RBAC evaluator', () => {
  it('denies by default when the subject holds no grant', () => {
    const decision = new RbacEvaluator(policy()).authorize(request())
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('no_covering_grant')
  })

  it('allows a role grant that covers the resource scope', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
    }))
    const decision = evaluator.authorize(request())
    expect(decision.allowed).toBe(true)
    expect(decision.rule).toBe('agent')
  })

  it('denies a grant that belongs to another principal', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-2', role: 'agent', scope: scope() }],
    }))
    expect(evaluator.authorize(request()).allowed).toBe(false)
  })

  it('covers a resource beneath the granted scope', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'operator', scope: scope({ departmentId: 'eng' }) }],
    }))
    const inside = evaluator.authorize(request({
      action: 'key:issue',
      resource: resource({ kind: 'key', scope: scope({ departmentId: 'eng', teamId: 'platform' }) }),
    }))
    const outside = evaluator.authorize(request({
      action: 'key:issue',
      resource: resource({ kind: 'key', scope: scope({ departmentId: 'sales' }) }),
    }))
    expect(inside.allowed).toBe(true)
    expect(outside.allowed).toBe(false)
  })

  it('does not let a scoped grant reach an ancestor scope', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'operator', scope: scope({ departmentId: 'eng', teamId: 'platform' }) }],
    }))
    const decision = evaluator.authorize(request({
      action: 'key:issue',
      resource: resource({ kind: 'key', scope: scope({ departmentId: 'eng' }) }),
    }))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('no_covering_grant')
  })

  it('denies an action the role does not list', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
    }))
    const decision = evaluator.authorize(request({ action: 'key:issue' }))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('role_lacks_permission')
  })

  it('lets an explicit deny override a grant', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'admin', scope: scope() }],
      denies: [{
        principalId: 'user-1',
        scope: scope({ departmentId: 'legal' }),
        actions: ['chat:complete'],
        resources: ['model'],
      }],
    }))
    const denied = evaluator.authorize(request({
      resource: resource({ scope: scope({ departmentId: 'legal' }) }),
    }))
    const allowed = evaluator.authorize(request({
      resource: resource({ scope: scope({ departmentId: 'eng' }) }),
    }))
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toBe('explicit_deny')
    expect(allowed.allowed).toBe(true)
  })

  it('lets a wildcard-principal deny override any grant', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'admin', scope: scope() }],
      denies: [{
        principalId: '*',
        scope: scope({ departmentId: 'legal' }),
        actions: ['*'],
        resources: ['*'],
      }],
    }))
    expect(evaluator.authorize(request({
      resource: resource({ scope: scope({ departmentId: 'legal' }) }),
    })).allowed).toBe(false)
  })

  it('applies a role-scoped deny only to a principal holding the role', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
      denies: [{
        role: 'agent',
        scope: scope(),
        actions: ['chat:complete'],
        resources: ['model'],
      }],
    }))
    expect(evaluator.authorize(request()).allowed).toBe(false)
  })

  it('ignores an unknown role', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'wizard', scope: scope() }],
    }))
    expect(evaluator.authorize(request()).allowed).toBe(false)
  })
})

describe('the console role catalogue (model groups v2 §3.4)', () => {
  it('no longer defines the developer role', () => {
    expect(DEFAULT_ROLES).not.toHaveProperty('developer')
  })

  it('carries no data-plane operation in any role', () => {
    for (const role of Object.values(DEFAULT_ROLES)) {
      for (const action of ['chat:complete', 'messages:complete', 'models:list']) {
        expect(role.actions).not.toContain(action)
      }
    }
  })

  it('keeps the admin wildcard as the console wildcard', () => {
    expect(DEFAULT_ROLES.admin?.actions).toEqual(['*'])
    expect(DEFAULT_ROLES.operator).toBeDefined()
    expect(DEFAULT_ROLES.viewer).toBeDefined()
    expect(DEFAULT_ROLES.auditor).toBeDefined()
    expect(DEFAULT_ROLES.billing_viewer).toBeDefined()
  })

  it('lets an operator issue keys and publish the registry but not write policy', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'operator', scope: scope() }],
    }))
    expect(evaluator.authorize(request({
      action: 'key:issue',
      resource: resource({ kind: 'key' }),
    })).allowed).toBe(true)
    expect(evaluator.authorize(request({
      action: 'registry:write',
      resource: resource({ kind: 'policy' }),
    })).allowed).toBe(true)
    expect(evaluator.authorize(request({
      action: 'policy:write',
      resource: resource({ kind: 'policy' }),
    })).allowed).toBe(false)
  })
})
