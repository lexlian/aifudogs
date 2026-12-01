// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { parseScopePath, scopeCovers, scopePath } from '@aifudogs/gateway-policy'

/**
 * Scope paths (D26).
 *
 * The five fixed fields still render the legacy path, so every existing grant
 * keeps resolving after the open-tree migration. A scope that carries a
 * materialized path renders that instead, because a tenant-defined kind
 * (`division`, `business_unit`) has no field to live in.
 */

describe('scope paths (D26)', () => {
  it('renders the five fields in the legacy form', () => {
    expect(scopePath({ orgId: 'acme' })).toBe('acme')
    expect(scopePath({ orgId: 'acme', departmentId: 'eng' })).toBe('acme/eng')
    expect(scopePath({ orgId: 'acme', departmentId: 'eng', teamId: 'platform' }))
      .toBe('acme/eng/platform')
    expect(scopePath({ orgId: 'acme', departmentId: 'eng', teamId: 'platform', projectId: 'gateway' }))
      .toBe('acme/eng/platform/gateway')
  })

  it('prefers a materialized path over the five fields', () => {
    // A customer-defined kind cannot be expressed as a field; the path is the
    // authority the policy compares.
    expect(scopePath({ orgId: 'acme', path: 'acme/emea/eng' }))
      .toBe('acme/emea/eng')
  })

  it('covers a subtree through the materialized path', () => {
    const grant = { orgId: 'acme', path: 'acme/emea' }
    const target = { orgId: 'acme', path: 'acme/emea/eng/platform' }
    expect(scopeCovers(grant, target)).toBe(true)
    expect(scopeCovers(target, grant)).toBe(false)
  })

  it('does not let a sibling path be covered', () => {
    const grant = { orgId: 'acme', path: 'acme/eng' }
    const sibling = { orgId: 'acme', path: 'acme/ops' }
    expect(scopeCovers(grant, sibling)).toBe(false)
  })

  it('validates a paired path as a scope and keeps prefix matching', () => {
    // A signed bundle's scopes pass through parseScopePath (compile/hydrate);
    // a display segment is just another non-empty segment and the leaf stays
    // the UUID that names the node.
    const eng = '11111111-1111-4111-8111-111111111111'
    const platform = '22222222-2222-4222-8222-222222222222'
    const sales = '33333333-3333-4333-8333-333333333333'
    const parent = `acme/engineering/${eng}`
    const child = `${parent}/platform/${platform}`
    const sibling = `acme/engineering/${eng}/sales/${sales}`
    expect(parseScopePath(child)?.orgUnitId).toBe(platform)
    expect(scopePath(parseScopePath(child) ?? { orgId: 'acme' })).toBe(child)
    expect(scopeCovers({ orgId: 'acme', path: parent }, { orgId: 'acme', path: child })).toBe(true)
    expect(scopeCovers({ orgId: 'acme', path: parent }, { orgId: 'acme', path: sibling })).toBe(true)
    expect(scopeCovers({ orgId: 'acme', path: child }, { orgId: 'acme', path: parent })).toBe(false)
  })
})
