// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { scopeChain } from '../src/components/shell/ScreenHeading.tsx'
import { childKindsOf, kindLabel } from '../src/screens/Organization.tsx'
import type { OrgUnitKind } from '../src/lib/api.ts'

describe('the effective-scope header', () => {
  it('renders the chain without empty levels', () => {
    expect(scopeChain({ orgId: 'acme' })).toEqual(['acme'])
    expect(scopeChain({ orgId: 'acme', departmentId: 'eng', teamId: 'platform' }))
      .toEqual(['acme', 'eng', 'platform'])
    expect(scopeChain({ orgId: 'acme', projectId: 'gateway' })).toEqual(['acme', 'gateway'])
  })

  it('keeps the application level when a delegation reaches it', () => {
    expect(scopeChain({
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'chat',
    })).toEqual(['acme', 'eng', 'platform', 'gateway', 'chat'])
  })
})

describe('the open org tree kind matrix (D80)', () => {
  const kinds: readonly OrgUnitKind[] = [
    { kind: 'org', rank: 0, allowedParents: [], segment: 'org', singletonPerParent: true },
    { kind: 'department', rank: 4, allowedParents: ['org'], segment: 'dept', singletonPerParent: false },
    { kind: 'team', rank: 5, allowedParents: ['department', 'division'], segment: 'team', singletonPerParent: false },
    { kind: 'squad', rank: 6, allowedParents: ['team'], segment: 'squad', singletonPerParent: false },
  ]

  it('offers a child kind only when allowedParents names the parent kind', () => {
    expect(childKindsOf('org', kinds).map(kind => kind.kind)).toEqual(['department'])
    expect(childKindsOf('department', kinds).map(kind => kind.kind)).toEqual(['team'])
    expect(childKindsOf('team', kinds).map(kind => kind.kind)).toEqual(['squad'])
    expect(childKindsOf('squad', kinds)).toEqual([])
    expect(childKindsOf(undefined, kinds)).toEqual([])
  })

  it('labels a seeded kind and falls back to a tenant-defined kind id', () => {
    expect(kindLabel('department')).toBe('Department')
    expect(kindLabel('squad')).toBe('squad')
  })
})
