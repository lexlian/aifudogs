// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  isScopePath,
  parseScopePath,
  scopeCovers,
  scopePath,
  scopeSegments,
  scopeWithin,
} from '../src/org.ts'

/** The one grammar identity, policy, the ledger and the control plane share. */

describe('the org scope path', () => {
  const org = { orgId: 'acme' }
  const dept = { orgId: 'acme', departmentId: 'eng' }
  const team = { ...dept, teamId: 'platform' }
  const project = { ...team, projectId: 'gateway' }
  const app = { ...project, applicationId: 'console' }

  it('renders each level as its id, in hierarchy order', () => {
    expect(scopePath(org)).toBe('acme')
    expect(scopePath(dept)).toBe('acme/eng')
    expect(scopePath(team)).toBe('acme/eng/platform')
    expect(scopePath(project)).toBe('acme/eng/platform/gateway')
    expect(scopePath(app)).toBe('acme/eng/platform/gateway/console')
  })

  it('prefers a materialized path when one is present (D26)', () => {
    expect(scopePath({ ...team, path: 'acme/eu' })).toBe('acme/eu')
    expect(scopePath({ ...team, path: '' })).toBe('acme/eng/platform')
  })

  it('parses what it renders, and re-renders it identically', () => {
    for (const scope of [dept, team, project, app]) {
      const path = scopePath(scope)
      const parsed = parseScopePath(path)
      expect(parsed?.orgId).toBe('acme')
      expect(scopePath(parsed ?? { orgId: 'acme' })).toBe(path)
    }
  })

  it('names the node a path resolves to, including the organization root (D81)', () => {
    expect(parseScopePath('acme')?.orgUnitId).toBe('acme')
    expect(parseScopePath('acme/eng')?.orgUnitId).toBe('eng')
    expect(parseScopePath('acme/holdings/emea')?.orgUnitId).toBe('emea')
  })

  it('refuses an empty segment, because it would name no node', () => {
    expect(parseScopePath('acme/')).toBeUndefined()
    expect(parseScopePath('/acme')).toBeUndefined()
    expect(parseScopePath('acme//eng')).toBeUndefined()
    expect(parseScopePath('')).toBeUndefined()
  })

  it('accepts any id, because the kinds are tenant data (D80)', () => {
    // The path carries ids only. Whether an id names a real node, and of what
    // kind, is the tree's question; the grammar only rejects an empty segment.
    expect(isScopePath('acme/eu')).toBe(true)
    expect(parseScopePath('acme/eu')?.orgUnitId).toBe('eu')
    expect(scopePath(parseScopePath('acme/eu') ?? { orgId: 'acme' })).toBe('acme/eu')
    expect(parseScopePath('acme/platform')).toBeDefined()
    expect(parseScopePath('acme/eng/sales')).toBeDefined()
    expect(isScopePath('acme/api')).toBe(true)
    expect(isScopePath('acme/dept')).toBe(true)
    expect(isScopePath('/admin/org/units')).toBe(false)
  })

  it('exposes the ids as segments, with a generic unit level', () => {
    expect(scopeSegments('acme/eng/platform')).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: 'eng' },
      { level: 'unit', id: 'platform' },
    ])
    expect(scopeSegments('acme/eu')).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: 'eu' },
    ])
    expect(scopeSegments('acme/api')).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: 'api' },
    ])
  })

  const eng = '11111111-1111-4111-8111-111111111111'
  const platform = '22222222-2222-4222-8222-222222222222'

  it('emits only the UUID node ids of a paired path, never the display segments', () => {
    expect(scopeSegments(`acme/engineering/${eng}`)).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: eng },
    ])
    expect(scopeSegments(`acme/engineering/${eng}/platform/${platform}`)).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: eng },
      { level: 'unit', id: platform },
    ])
  })

  it('does not mistake a display segment that looks like an id for a unit', () => {
    // A mutable slug is never an id, even when its text has UUID shape; only
    // the alternating positions 2, 4, 6, … carry node ids.
    expect(scopeSegments(`acme/${platform}/${eng}`)).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: eng },
    ])
    expect(scopeSegments(`acme/engineering/${eng}/platform/${platform}/guild`)).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: eng },
      { level: 'unit', id: platform },
    ])
  })

  it('keeps the legacy all-id reading when no UUID sits at index 2, 4, 6, …', () => {
    // The heuristic is shape-based, not a parity check: an even count of
    // legacy ids still yields every post-root segment as a unit id.
    expect(scopeSegments('acme/eng/platform')).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: 'eng' },
      { level: 'unit', id: 'platform' },
    ])
    expect(scopeSegments('acme/eu')).toEqual([
      { level: 'org', id: 'acme' },
      { level: 'unit', id: 'eu' },
    ])
    expect(scopeSegments('acme')).toEqual([{ level: 'org', id: 'acme' }])
  })

  it('parses a paired path to its UUID leaf and compares it by prefix', () => {
    const daughter = { orgId: 'acme', path: `acme/engineering/${eng}` }
    const leaf = { orgId: 'acme', path: `acme/engineering/${eng}/platform/${platform}` }
    expect(parseScopePath(leaf.path)?.orgUnitId).toBe(platform)
    expect(scopePath(parseScopePath(leaf.path) ?? { orgId: 'acme' })).toBe(leaf.path)
    expect(scopeCovers(daughter, leaf)).toBe(true)
    expect(scopeCovers(leaf, daughter)).toBe(false)
  })

  it('covers a subtree, never a sibling and never an ancestor', () => {
    expect(scopeCovers(org, app)).toBe(true)
    expect(scopeCovers(dept, app)).toBe(true)
    expect(scopeCovers(team, project)).toBe(true)
    expect(scopeCovers(dept, { orgId: 'acme', departmentId: 'sales' })).toBe(false)
    expect(scopeCovers(team, dept)).toBe(false)
    expect(scopeCovers(dept, dept)).toBe(true)
    expect(scopeWithin(app, dept)).toBe(true)
    expect(scopeWithin(dept, app)).toBe(false)
  })

  it('compares custom paths by prefix, so a node never covers its sibling', () => {
    const cell = { orgId: 'acme', path: 'acme/eu' }
    const node = { orgId: 'acme', path: 'acme/eu/gateway' }
    const sibling = { orgId: 'acme', path: 'acme/us' }
    expect(scopeCovers(cell, node)).toBe(true)
    expect(scopeCovers(cell, sibling)).toBe(false)
  })
})
