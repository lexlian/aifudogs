// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import {
  DEFAULT_ROLES,
  POLICY_CONFIG_KEY,
  POLICY_FORMAT_VERSION,
  PolicyCompilationError,
  compilePolicy,
  compilePolicyBundle,
  hydratePolicy,
  readCompiledPolicy,
  scopePath,
  validatePolicy,
} from '@aifudogs/gateway-policy'
import type { CompiledPolicy, PolicyDocument } from '@aifudogs/gateway-policy'

/**
 * The canonical form of a compiled policy: the orderings the compiler imposes
 * so the same document always produces the same bytes, and the strictness of
 * the read-back path that a data plane relies on when it hydrates a bundle.
 */

const signer = createHmacSigner('test-secret')

/** The authoring document every case starts from. */
function document(overrides: Partial<PolicyDocument> = {}): PolicyDocument {
  return {
    roles: [
      { name: 'admin', actions: ['*'], resources: ['*'] },
      { name: 'viewer', actions: ['key:issue'], resources: ['key'] },
      { name: 'developer', actions: ['chat:complete'], resources: ['model'] },
    ],
    grants: [],
    denies: [],
    abac: [],
    ...overrides,
  }
}

describe('the compiled policy form', () => {
  it('orders the role catalogue by name, not by authoring order', () => {
    const compiled = compilePolicy(document({
      roles: [
        { name: 'viewer', actions: ['key:issue', 'key:read'], resources: ['key'] },
        { name: 'admin', actions: ['*'], resources: ['*'] },
      ],
    }))
    expect(Object.keys(compiled.rbac.roles)).toEqual(['admin', 'viewer'])
    // The action and resource lists are sorted as well, so the digest is stable.
    expect(compiled.rbac.roles.viewer?.actions).toEqual(['key:issue', 'key:read'])
  })

  it('orders grants by principal, then role, then scope', () => {
    const compiled = compilePolicy(document({
      grants: [
        { principalId: 'user-2', role: 'admin', scope: 'acme' },
        { principalId: 'user-1', role: 'viewer', scope: 'acme' },
        { principalId: 'user-1', role: 'developer', scope: 'acme/eng' },
        { principalId: 'user-1', role: 'developer', scope: 'acme' },
        { principalId: 'user-1', role: 'developer', scope: 'acme' },
      ],
    }))
    expect(compiled.rbac.grants.map(grant => `${grant.principalId} ${grant.role} ${grant.scope}`)).toEqual([
      'user-1 developer acme',
      'user-1 developer acme',
      'user-1 developer acme/eng',
      'user-1 viewer acme',
      'user-2 admin acme',
    ])
  })

  it('carries only the deny conditions the rule names', () => {
    const compiled = compilePolicy(document({
      denies: [
        { principalId: '*', scope: 'acme/legal', actions: ['chat:complete'], resources: ['model'] },
        { role: 'developer', scope: 'acme', actions: ['key:issue', 'chat:complete'], resources: ['model', 'key'] },
        { principalId: 'user-1', role: 'viewer', scope: 'acme', actions: ['audit:read'], resources: ['audit'] },
      ],
    }))
    expect(compiled.rbac.denies.map(deny => deny.scope)).toEqual(['acme', 'acme', 'acme/legal'])
    const [roleOnly, both, principalOnly] = compiled.rbac.denies
    // A rule that names no principal must not carry the key at all: the
    // hydrated shape uses `undefined` to mean "every principal".
    expect('principalId' in roleOnly!).toBe(false)
    expect(roleOnly!.role).toBe('developer')
    expect(roleOnly!.actions).toEqual(['chat:complete', 'key:issue'])
    expect(roleOnly!.resources).toEqual(['key', 'model'])
    expect(both!.principalId).toBe('user-1')
    expect(both!.role).toBe('viewer')
    expect('role' in principalOnly!).toBe(false)
  })

  it('carries only the ABAC fields a rule sets and orders rules by id', () => {
    const compiled = compilePolicy(document({
      abac: [
        { id: 'b', effect: 'forbid', when: {}, actions: ['key:issue', 'chat:complete'] },
        { id: 'a', effect: 'permit', when: {}, exclusive: true },
        { id: 'c', effect: 'permit', when: {}, exclusive: false },
      ],
    }))
    expect(compiled.abac.rules.map(rule => rule.id)).toEqual(['a', 'b', 'c'])
    const [a, b, c] = compiled.abac.rules
    expect('actions' in a!).toBe(false)
    expect(a!.exclusive).toBe(true)
    expect(b!.actions).toEqual(['chat:complete', 'key:issue'])
    expect('exclusive' in b!).toBe(false)
    // `exclusive: false` is the default and is dropped from the canonical form.
    expect('exclusive' in c!).toBe(false)
  })

  it('orders role mappings by external role, then role, then scope', () => {
    const compiled = compilePolicy(document({
      roleMappings: [
        { externalRole: 'z-role', role: 'developer', scope: 'acme' },
        { externalRole: 'a-role', role: 'viewer', scope: 'acme' },
        { externalRole: 'a-role', role: 'developer', scope: 'acme/eng' },
        { externalRole: 'a-role', role: 'developer', scope: 'acme' },
      ],
    }))
    expect(compiled.rbac.roleMappings?.map(mapping =>
      `${mapping.externalRole} ${mapping.role} ${mapping.scope}`)).toEqual([
      'a-role developer acme',
      'a-role developer acme/eng',
      'a-role viewer acme',
      'z-role developer acme',
    ])
  })

  it('omits the role-mapping key when the document carries no mapping', () => {
    const compiled = compilePolicy(document())
    expect('roleMappings' in compiled.rbac).toBe(false)
  })

  it('renders a scope as the path the bundle stores', () => {
    expect(scopePath({ orgId: 'acme', departmentId: 'eng', teamId: 'platform' }))
      .toBe('acme/eng/platform')
    expect(scopePath({ orgId: 'acme', path: 'acme/eu' })).toBe('acme/eu')
  })
})

describe('reading a compiled policy back', () => {
  const compiled = compilePolicy(document())

  it('refuses a config whose policy has another format version', () => {
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: { ...compiled, version: POLICY_FORMAT_VERSION + 1 } }))
      .toBeUndefined()
  })

  it('refuses a config whose RBAC or ABAC half is not an object', () => {
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: { ...compiled, rbac: null } })).toBeUndefined()
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: { ...compiled, abac: null } })).toBeUndefined()
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: { ...compiled, abac: undefined } })).toBeUndefined()
  })

  it('refuses a policy key that is not an object', () => {
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: null })).toBeUndefined()
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: 'policy' })).toBeUndefined()
  })

  it('returns the compiled policy it was given', () => {
    expect(readCompiledPolicy({ [POLICY_CONFIG_KEY]: compiled })).toBe(compiled)
  })

  it('refuses a compiled document whose rules are not shaped as rules', () => {
    const config = (value: unknown): Record<string, unknown> => ({
      [POLICY_CONFIG_KEY]: { ...compiled, ...(value as Record<string, unknown>) },
    })
    expect(readCompiledPolicy(config({ rbac: { ...compiled.rbac, grants: 'none' } }))).toBeUndefined()
    expect(readCompiledPolicy(config({ rbac: { ...compiled.rbac, denies: [{ scope: 1 }] } }))).toBeUndefined()
    expect(readCompiledPolicy(config({
      rbac: { ...compiled.rbac, roles: { developer: { actions: 'chat:complete', resources: [] } } },
    }))).toBeUndefined()
    expect(readCompiledPolicy(config({ abac: { rules: 'none' } }))).toBeUndefined()
  })
})

describe('validating a policy document', () => {
  it('refuses a malformed grant, an unknown role, and a malformed deny', () => {
    const issues = validatePolicy(document({
      grants: [
        { principalId: 'user-1', role: 'developer', scope: 'acme' },
        { principalId: 'user-2', role: 'developer', scope: 'team/eng/' },
      ],
      denies: [
        { role: 'missing', scope: 'acme', actions: ['*'], resources: ['*'] },
      ],
    }))
    expect(issues).toEqual([
      expect.objectContaining({ rule: 'grant:user-2', code: 'invalid_scope' }),
      expect.objectContaining({ code: 'unknown_role' }),
    ])
    expect(() => compilePolicy(document({
      grants: [{ principalId: 'user-2', role: 'developer', scope: 'team/eng/' }],
    }))).toThrow(PolicyCompilationError)
  })

  it('refuses a duplicate role and an unknown action or resource kind', () => {
    const issues = validatePolicy(document({
      roles: [
        { name: 'developer', actions: ['chat:complete'], resources: ['model'] },
        { name: 'developer', actions: ['made:up'], resources: ['planet'] },
      ],
    }))
    expect(issues.map(issue => issue.code)).toEqual([
      'duplicate_role', 'unknown_action', 'unknown_resource',
    ])
  })
})

describe('hydrating a compiled policy', () => {
  it('hydrates every grant, deny and mapping whose scope parses', () => {
    const compiled: CompiledPolicy = {
      version: POLICY_FORMAT_VERSION,
      rbac: {
        roles: { developer: { actions: ['chat:complete'], resources: ['model'] } },
        grants: [
          { principalId: 'user-1', role: 'developer', scope: 'acme' },
          { principalId: 'user-2', role: 'developer', scope: 'acme/eng/platform' },
        ],
        denies: [
          { principalId: 'user-1', scope: 'acme', actions: ['chat:complete'], resources: ['model'] },
          { role: 'developer', scope: 'acme', actions: ['key:issue'], resources: ['key'] },
        ],
        roleMappings: [
          { externalRole: 'asserted', role: 'developer', scope: 'acme' },
        ],
      },
      abac: { rules: [{ id: 'r1', effect: 'forbid', when: {} }] },
    }
    const hydrated = hydratePolicy(compiled)

    expect(hydrated.rbac.grants).toHaveLength(2)
    expect(hydrated.rbac.grants[1]?.scope).toEqual({
      orgId: 'acme', orgUnitId: 'platform', path: 'acme/eng/platform',
    })
    expect(hydrated.rbac.denies).toHaveLength(2)
    expect('principalId' in hydrated.rbac.denies[0]!).toBe(true)
    expect('role' in hydrated.rbac.denies[0]!).toBe(false)
    expect('role' in hydrated.rbac.denies[1]!).toBe(true)
    expect('principalId' in hydrated.rbac.denies[1]!).toBe(false)
    expect(hydrated.rbac.mappings).toEqual([
      { externalRole: 'asserted', role: 'developer', scope: { orgId: 'acme', orgUnitId: 'acme', path: 'acme' } },
    ])
    expect(hydrated.abac.rules).toEqual(compiled.abac.rules)
  })

  it('refuses a compiled grant, deny or mapping whose scope does not parse', () => {
    const base: CompiledPolicy = {
      version: POLICY_FORMAT_VERSION,
      rbac: {
        roles: { developer: { actions: ['chat:complete'], resources: ['model'] } },
        grants: [{ principalId: 'user-1', role: 'developer', scope: 'acme' }],
        denies: [],
        roleMappings: [],
      },
      abac: { rules: [] },
    }
    const withGrant: CompiledPolicy = {
      ...base,
      rbac: { ...base.rbac, grants: [{ principalId: 'user-2', role: 'developer', scope: 'team/eng/' }] },
    }
    expect(() => hydratePolicy(withGrant)).toThrow(PolicyCompilationError)

    const withDeny: CompiledPolicy = {
      ...base,
      rbac: {
        ...base.rbac,
        denies: [{ principalId: 'user-1', scope: 'nope/', actions: ['*'], resources: ['*'] }],
      },
    }
    expect(() => hydratePolicy(withDeny)).toThrow(PolicyCompilationError)

    const withMapping: CompiledPolicy = {
      ...base,
      rbac: {
        ...base.rbac,
        roleMappings: [{ externalRole: 'broken', role: 'developer', scope: 'dept/eng/' }],
      },
    }
    expect(() => hydratePolicy(withMapping)).toThrow(PolicyCompilationError)
  })

  it('reproduces the default role catalogue through a bundle', () => {
    const compiled = compilePolicy(document({
      roles: Object.values(DEFAULT_ROLES).map(role => ({
        name: role.name,
        actions: role.actions,
        resources: role.resources,
      })),
    }))
    expect(Object.keys(hydratePolicy(compiled).rbac.roles).sort()).toEqual(Object.keys(DEFAULT_ROLES).sort())
  })
})

describe('the compiled bundle envelope', () => {
  it('carries extra authenticated config while the compiled policy keeps its key', () => {
    const bundle = compilePolicyBundle(4, document(), signer, {
      compiledAt: '2026-06-01T00:00:00.000Z',
      extraConfig: { keys: [{ id: 'k1' }], [POLICY_CONFIG_KEY]: 'shadowed' },
    })
    expect(bundle.config.keys).toEqual([{ id: 'k1' }])
    expect(readCompiledPolicy(bundle.config)?.version).toBe(POLICY_FORMAT_VERSION)
    expect(bundle.generation).toMatch(/^gen_4_[0-9a-f]{16}$/)
  })
})
