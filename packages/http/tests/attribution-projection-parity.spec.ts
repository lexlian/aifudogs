// SPDX-License-Identifier: Apache-2.0
/**
 * The ledger row consumes only its declared subset of the one projection.
 *
 * The whole attribution is rebuilt by the pre-refactor hand projection and
 * compared as canonical bytes, so a dropped `attributed`/`policyGeneration`, a
 * renamed path alias or an added `roles` field fails here.
 */
import { describe, expect, it } from 'vitest'
import type { Principal } from '@aifudogs/gateway-core'
import { attributionRecord } from '@aifudogs/gateway-plugin'
import { attributionOf } from '../src/usage-record.ts'

function bytes(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(bytes).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${bytes(record[key])}`).join(',')}}`
}

const principal: Principal = {
  tenant: 'acme',
  orgUnitId: 'platform',
  path: 'acme/eng/platform',
  budgetTags: ['bt-b', 'bt-a'],
  keyId: 'key-7',
  principalId: 'user-7',
  principalType: 'user',
  credentialFamily: 'oidc',
  attributed: true,
  policyGeneration: 'gen-7',
  roles: ['admin', 'reader'],
}

const facts = {
  budgetTags: [
    { id: 'bt-a', name: 'Team A' },
    { id: 'bt-b', name: 'Team B' },
  ],
}

/** The six keys the row declares from {@link attributionRecord}. */
const SUBSET_KEYS = ['path', 'pathVersion', 'principalType', 'keyId', 'principalId', 'credentialFamily'] as const

describe('the ledger attribution is a declared subset', () => {
  it('takes exactly the declared projection fields, byte for byte', () => {
    const attribution = attributionOf(principal, facts)
    expect(attribution).toBeDefined()
    const projected = attributionRecord(principal).usage
    for (const key of SUBSET_KEYS) {
      expect(attribution?.[key]).toBe(projected[key])
    }
    expect(Object.keys(projected).sort()).toEqual([...SUBSET_KEYS].sort())
    expect(attribution?.pathVersion).toBe(1)
  })

  it('matches the pre-refactor hand projection byte for byte', () => {
    const attribution = attributionOf(principal, facts)
    // Rebuild exactly what `attributionOf` wrote before the projection landed.
    const handProjected = {
      orgId: principal.tenant,
      orgUnitId: principal.orgUnitId,
      path: principal.path,
      pathVersion: 1,
      budgetTagIds: ['bt-b', 'bt-a'],
      budgetTagNames: ['Team B', 'Team A'],
      budgetTagId: 'bt-b',
      budgetTagName: 'Team B',
      principalType: principal.principalType,
      keyId: principal.keyId,
      principalId: principal.principalId,
      credentialFamily: principal.credentialFamily,
      attributed: principal.attributed,
      policyGeneration: principal.policyGeneration,
    }
    expect(bytes(attribution)).toBe(bytes(handProjected))
  })

  it('carries no roles into the row', () => {
    expect(bytes(attributionOf(principal, facts))).not.toContain('roles')
    expect(attributionOf(principal, facts)).not.toHaveProperty('roles')
  })
})
