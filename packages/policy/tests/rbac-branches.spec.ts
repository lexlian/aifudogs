// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_ROLES,
  RbacEvaluator,
  mappedRoles,
  scopePath,
} from '@aifudogs/gateway-policy'
import type {
  AuthorizationRequest,
  RbacPolicy,
  ResourceKind,
  RoleDefinition,
  Scope,
  Subject,
} from '@aifudogs/gateway-policy'

/**
 * The RBAC edge cases the default suite leaves open: a policy that omits its
 * optional lists, a role that matches the action but not the resource, a
 * mapping that resolves to a role the catalogue does not define, and a deny
 * that names a role the subject holds only through a mapping.
 */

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

/** A request against a model. */
function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    subject: subject(),
    action: 'chat:complete',
    resource: { kind: 'model', id: 'gpt-5', scope: scope(), attributes: {} },
    context: { at: new Date('2026-06-01T12:00:00.000Z') },
    ...overrides,
  }
}

/** A data-plane role declared by the suite, not by the shipped catalogue. */
const AGENT: RoleDefinition = { name: 'agent', actions: ['chat:complete'], resources: ['*'] }

/** A policy over the default catalogue plus the suite's agent role. */
function policy(overrides: Partial<RbacPolicy> = {}): RbacPolicy {
  return { roles: { ...DEFAULT_ROLES, agent: AGENT }, grants: [], denies: [], ...overrides }
}

describe('the mapped-role resolver', () => {
  const mappings = [
    { externalRole: 'ai-admin', role: 'admin', scope: scope() },
    { externalRole: 'team-lead', role: 'viewer', scope: scope({ departmentId: 'eng' }) },
  ]

  it('returns nothing when the subject asserts no role', () => {
    expect(mappedRoles(policy({ mappings }), [], scope())).toEqual([])
  })

  it('returns nothing when the policy carries no mapping', () => {
    expect(mappedRoles(policy(), ['ai-admin'], scope())).toEqual([])
  })

  it('returns the gateway role a mapping covers the target with', () => {
    expect(mappedRoles(policy({ mappings }), ['ai-admin'], scope({ departmentId: 'sales' })))
      .toEqual(['admin'])
    expect(mappedRoles(policy({ mappings }), ['team-lead'], scope({ departmentId: 'eng', teamId: 'platform' })))
      .toEqual(['viewer'])
  })

  it('does not map a role over a sibling scope', () => {
    expect(mappedRoles(policy({ mappings }), ['team-lead'], scope({ departmentId: 'sales' }))).toEqual([])
  })
})

describe('the RBAC evaluator with an incomplete policy', () => {
  it('treats a policy with no deny and no mapping list as empty lists', () => {
    const sparse = { roles: { ...DEFAULT_ROLES, agent: AGENT }, grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }] } as RbacPolicy
    const decision = new RbacEvaluator(sparse).authorize(request())
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('role_grant')
  })

  it('denies a grant whose role matches the action but not the resource kind', () => {
    const evaluator = new RbacEvaluator(policy({
      roles: {
        model_reader: { name: 'model_reader', actions: ['chat:complete'], resources: ['model'] },
      },
      grants: [{ principalId: 'user-1', role: 'model_reader', scope: scope() }],
    }))
    const decision = evaluator.authorize(request({ resource: { kind: 'key' as ResourceKind, id: 'k1', scope: scope(), attributes: {} } }))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('role_lacks_permission')
  })

  it('does not let a mapping name a role the catalogue lacks', () => {
    const evaluator = new RbacEvaluator(policy({
      mappings: [{ externalRole: 'asserted', role: 'wizard', scope: scope() }],
    }))
    const decision = evaluator.authorize(request({ subject: subject({ roles: ['asserted'] }) }))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('no_covering_grant')
  })

  it('denies a mapped role that lacks the action or the resource kind', () => {
    const evaluator = new RbacEvaluator(policy({
      roles: {
        model_agent: { name: 'model_agent', actions: ['chat:complete'], resources: ['model'] },
      },
      mappings: [{ externalRole: 'asserted', role: 'model_agent', scope: scope() }],
    }))
    const actionMiss = evaluator.authorize(request({
      action: 'key:issue',
      subject: subject({ roles: ['asserted'] }),
    }))
    const kindMiss = evaluator.authorize(request({
      subject: subject({ roles: ['asserted'] }),
      resource: { kind: 'key', id: 'k1', scope: scope(), attributes: {} },
    }))
    expect(actionMiss.allowed).toBe(false)
    expect(actionMiss.reason).toBe('no_covering_grant')
    expect(kindMiss.allowed).toBe(false)
    expect(kindMiss.reason).toBe('no_covering_grant')
  })
})

describe('the deny rules', () => {
  it('matches a deny that names a role held through a mapping', () => {
    const evaluator = new RbacEvaluator(policy({
      mappings: [{ externalRole: 'ai-admin', role: 'admin', scope: scope() }],
      denies: [{ role: 'admin', scope: scope(), actions: ['chat:complete'], resources: ['model'] }],
    }))
    const decision = evaluator.authorize(request({ subject: subject({ roles: ['ai-admin'] }) }))
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('explicit_deny')
    expect(decision.rule).toBe('admin')
  })

  it('ignores a deny that names a role the subject does not hold', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
      denies: [{ role: 'auditor', scope: scope(), actions: ['chat:complete'], resources: ['model'] }],
    }))
    expect(evaluator.authorize(request()).allowed).toBe(true)
  })

  it('matches a deny whose role is the wildcard', () => {
    const evaluator = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
      denies: [{ role: '*', scope: scope(), actions: ['chat:complete'], resources: ['model'] }],
    }))
    const decision = evaluator.authorize(request())
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toBe('explicit_deny')
  })

  it('ignores a deny whose action or resource does not match', () => {
    const actionMiss = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
      denies: [{ principalId: '*', scope: scope(), actions: ['key:issue'], resources: ['model'] }],
    }))
    const resourceMiss = new RbacEvaluator(policy({
      grants: [{ principalId: 'user-1', role: 'agent', scope: scope() }],
      denies: [{ principalId: '*', scope: scope(), actions: ['chat:complete'], resources: ['key'] }],
    }))
    expect(actionMiss.authorize(request()).allowed).toBe(true)
    expect(resourceMiss.authorize(request()).allowed).toBe(true)
  })
})

describe('the serialized scope', () => {
  it('renders a scope as its path', () => {
    expect(scopePath({ orgId: 'acme', departmentId: 'eng' })).toBe('acme/eng')
  })
})
