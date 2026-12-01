// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  parseScopePath,
  resourceScope,
  scopeWithin,
} from '@aifudogs/gateway-policy'
import type { Scope } from '@aifudogs/gateway-policy'

/**
 * The scope-path parser: a path that is not rooted at an organization, has an
 * odd segment count or ends in a dangling segment must not parse — a
 * permissive parser would let a malformed grant widen authority. The
 * *vocabulary* is deliberately not checked here: the kinds are tenant data
 * (D80), so the tree's allowed-parent rule decides whether a level may exist,
 * not the grammar. The resource resolver is the other half: an id may name a
 * node of its own, and everything it does not name is inherited from the
 * caller.
 */

/** A fully populated caller scope. */
const caller: Scope = {
  orgId: 'acme',
  departmentId: 'eng',
  teamId: 'platform',
  projectId: 'gateway',
  applicationId: 'console',
}

describe('the scope-path parser', () => {
  it('round-trips every level of the hierarchy', () => {
    expect(parseScopePath('acme/eng/platform/gateway/console')).toEqual({
      orgId: 'acme',
      orgUnitId: 'console',
      path: 'acme/eng/platform/gateway/console',
    })
  })

  it('parses a path that stops at a project', () => {
    expect(parseScopePath('acme/eng/platform/gateway')).toEqual({
      orgId: 'acme',
      orgUnitId: 'gateway',
      path: 'acme/eng/platform/gateway',
    })
  })

  it('treats every segment after the first as a node id', () => {
    // The first segment IS the organization: `org` is a legal organization id,
    // not a level keyword.
    expect(parseScopePath('org')).toEqual({ orgId: 'org', orgUnitId: 'org', path: 'org' })
    expect(parseScopePath('team/eng')).toEqual({ orgId: 'team', orgUnitId: 'eng', path: 'team/eng' })
    expect(parseScopePath('dept/eng/platform')?.orgUnitId).toBe('platform')
  })


  it('accepts a repeated id, because the tree decides', () => {
    // D80: the kinds are tenant data and the path carries ids only. Whether a
    // node may sit under a parent is the tree's allowed-parent rule, not the
    // grammar's — so the parser accepts the shape and the control plane
    // refuses the node.
    expect(parseScopePath('acme/eng/sales')?.orgUnitId).toBe('sales')
    expect(parseScopePath('acme/eng/gateway')?.orgUnitId).toBe('gateway')
    expect(parseScopePath('acme/eng/eng')?.orgUnitId).toBe('eng')
    expect(parseScopePath('acme/eng//gateway')).toBeUndefined()
  })

  it('compares containment in one direction only', () => {
    const org: Scope = { orgId: 'acme' }
    const dept: Scope = { orgId: 'acme', departmentId: 'eng' }
    expect(scopeWithin(dept, org)).toBe(true)
    expect(scopeWithin(org, dept)).toBe(false)
    expect(scopeWithin(dept, dept)).toBe(true)
  })
})

describe('the resource scope resolver', () => {
  it('lets an id name a node of its own kind', () => {
    expect(resourceScope('org', 'org:other', caller)).toEqual({ orgId: 'other' })
    expect(resourceScope('department', 'department:sales', caller))
      .toEqual({ orgId: 'acme', departmentId: 'sales' })
    expect(resourceScope('team', 'team:core', caller))
      .toEqual({ orgId: 'acme', departmentId: 'eng', teamId: 'core' })
    expect(resourceScope('project', 'project:console', caller)).toEqual({
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'console',
    })
    expect(resourceScope('application', 'application:api', caller)).toEqual({
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'api',
    })
  })

  it('inherits only the levels the caller actually carries', () => {
    const orgOnly: Scope = { orgId: 'acme' }
    expect(resourceScope('team', 'team:core', orgOnly)).toEqual({ orgId: 'acme', teamId: 'core' })
    expect(resourceScope('project', 'project:gateway', orgOnly))
      .toEqual({ orgId: 'acme', projectId: 'gateway' })
    expect(resourceScope('application', 'application:api', orgOnly))
      .toEqual({ orgId: 'acme', applicationId: 'api' })
  })

  it('inherits the caller scope for an id that names no node', () => {
    expect(resourceScope('team', 'plain-id', caller)).toBe(caller)
    expect(resourceScope('team', ':value', caller)).toBe(caller)
    expect(resourceScope('team', 'team:', caller)).toBe(caller)
  })

  it('ignores an id that names a different kind', () => {
    expect(resourceScope('team', 'department:eng', caller)).toBe(caller)
    expect(resourceScope('model', 'team:platform', caller)).toBe(caller)
  })
})
