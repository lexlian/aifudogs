// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  CasbinEvaluator,
  DEFAULT_ROLES,
  PolicyCompilationError,
  RbacEvaluator,
  compilePolicy,
  lintAbacRules,
  subjectOf,
} from '@aifudogs/gateway-policy'
import type {
  AuthorizationRequest,
  RbacPolicy,
  RoleMapping,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'
import type { Principal } from '@aifudogs/gateway-core'

/**
 * The role-mapping decision (D-role-mapping): an asserted role becomes
 * authority only through a control-plane mapping, and both engines resolve it
 * the same way. The linter decision (D-abac-authoring) and the subject shape
 * (D-attribution) are asserted alongside, because they share the request path.
 */

/** A scope under the organization. */
function scope(overrides: Partial<Scope> = {}): Scope {
  return { orgId: 'acme', ...overrides }
}

/** A subject carrying asserted roles and no explicit grant. */
function subject(roles: readonly string[]): Subject {
  return { principalId: 'user-1', principalType: 'user', scope: scope(), roles, attributes: {} }
}

/** A request against a chat completion. */
function request(roles: readonly string[], target: Scope = scope()): AuthorizationRequest {
  return {
    subject: subject(roles),
    action: 'chat:complete',
    resource: { kind: 'model', id: 'gpt-5', scope: target, attributes: {} },
    context: { at: new Date('2026-06-01T12:00:00Z') },
  }
}

/** The mapping `ai-platform-admin` → `admin` over the org. */
const mapping: RoleMapping = { externalRole: 'ai-platform-admin', role: 'admin', scope: scope() }

/** A policy with one mapping and no grants. */
function policy(mappings: readonly RoleMapping[] = [mapping]): RbacPolicy {
  return { roles: DEFAULT_ROLES, grants: [], denies: [], mappings }
}

describe('role mappings (D-role-mapping)', () => {
  it('allows a mapped role without any delegation row', () => {
    const decision = new RbacEvaluator(policy()).authorize(request(['ai-platform-admin']))
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('role_mapping')
    expect(decision.rule).toBe('admin')
  })

  it('denies an unmapped role and names the reason', () => {
    const decision = new RbacEvaluator(policy()).authorize(request(['developer']))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('unmapped_role')
  })

  it('does not cover a sibling scope', () => {
    const narrow = new RbacEvaluator(policy([
      { externalRole: 'ai-platform-admin', role: 'admin', scope: scope({ departmentId: 'eng' }) },
    ]))
    const sibling = scope({ departmentId: 'sales' })
    expect(narrow.authorize(request(['ai-platform-admin'], sibling)).allowed).toBe(false)
    expect(narrow.authorize(request(['ai-platform-admin'], scope({ departmentId: 'eng' }))).allowed).toBe(true)
  })

  it('agrees with the Casbin engine on allow and deny', async () => {
    const inHouse = new RbacEvaluator(policy())
    const casbin = await CasbinEvaluator.create(policy())
    const allowed = request(['ai-platform-admin'])
    expect(inHouse.authorize(allowed).allowed).toBe(casbin.authorize(allowed).allowed)

    const denied = request(['developer'])
    expect(inHouse.authorize(denied).allowed).toBe(false)
    expect(casbin.authorize(denied).allowed).toBe(false)
    expect(casbin.authorize(denied).reason).toBe(inHouse.authorize(denied).reason)
  })

  it('gives the same denial reason for a mapped role that lacks the action', async () => {
    const mapped: RbacPolicy = {
      roles: DEFAULT_ROLES,
      grants: [],
      denies: [],
      mappings: [{ externalRole: 'ai-developer', role: 'developer', scope: scope() }],
    }
    const askForAKey: AuthorizationRequest = { ...request(['ai-developer']), action: 'key:issue' }
    const expected = new RbacEvaluator(mapped).authorize(askForAKey)
    const actual = (await CasbinEvaluator.create(mapped)).authorize(askForAKey)
    expect({ allowed: actual.allowed, reason: actual.reason })
      .toEqual({ allowed: expected.allowed, reason: expected.reason })
    expect(expected.reason).toBe('no_covering_grant')
  })

  it('still lets an explicit deny override a mapped role', async () => {
    const denied: RbacPolicy = {
      ...policy(),
      denies: [{ principalId: 'user-1', scope: scope(), actions: ['chat:complete'], resources: ['model'] }],
    }
    expect(new RbacEvaluator(denied).authorize(request(['ai-platform-admin'])).allowed).toBe(false)
    const casbin = await CasbinEvaluator.create(denied)
    expect(casbin.authorize(request(['ai-platform-admin'])).allowed).toBe(false)
  })

  it('refuses a mapping to an unknown role or a malformed scope at compile time', () => {
    const unknown = () => compilePolicy({
      roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
      grants: [],
      denies: [],
      abac: [],
      roleMappings: [{ externalRole: 'x', role: 'not_a_role', scope: 'acme' }],
    })
    expect(unknown).toThrow(PolicyCompilationError)

    const malformed = () => compilePolicy({
      roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
      grants: [],
      denies: [],
      abac: [],
      roleMappings: [{ externalRole: 'x', role: 'admin', scope: 'team/eng/' }],
    })
    expect(malformed).toThrow(PolicyCompilationError)
  })
})

describe('the ABAC producer linter (D-abac-authoring)', () => {
  it('accepts a rule that names a produced attribute', () => {
    expect(lintAbacRules([
      { id: 'ok', effect: 'forbid', when: { dataClass: { in: ['restricted'] } } },
    ])).toEqual([])
  })

  it('rejects a rule with no producer, an unknown class, and an empty set', () => {
    const issues = lintAbacRules([
      { id: 'dead', effect: 'forbid', when: { madeUp: { in: ['x'] } } as never },
      { id: 'class', effect: 'forbid', when: { dataClass: { in: ['top-secret'] } } },
      { id: 'empty', effect: 'forbid', when: { model: { in: [] } } },
    ])
    expect(issues.map(issue => issue.code)).toEqual(['no_producer', 'unknown_data_class', 'unreachable'])
  })

  it('makes the compiler refuse a dead rule rather than ship it', () => {
    expect(() => compilePolicy({
      roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
      grants: [],
      denies: [],
      abac: [{ id: 'dead', effect: 'forbid', when: { madeUp: { in: ['x'] } } as never }],
    })).toThrow(PolicyCompilationError)
  })
})

describe('the policy subject (D-attribution)', () => {
  it('keeps a service account distinguishable from a human', () => {
    const principal: Principal = {
      tenant: 'acme',
      principalId: 'worker-1',
      principalType: 'service_account',
      roles: [],
    }
    expect(subjectOf(principal).principalType).toBe('service_account')
  })

  it('never constructs an anonymous subject', () => {
    const principal: Principal = { tenant: 'acme', roles: [] }
    expect(subjectOf(principal).principalId).toBe('acme')
    expect(JSON.stringify(subjectOf(principal))).not.toContain('anonymous')
  })

  it('projects a materialized path into the scope', () => {
    const principal: Principal = {
      tenant: 'acme',
      path: 'acme/eu/gateway',
      roles: [],
    }
    expect(subjectOf(principal).scope.path).toBe('acme/eu/gateway')
  })
})
