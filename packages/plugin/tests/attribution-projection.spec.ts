// SPDX-License-Identifier: Apache-2.0
/**
 * The one principal-attribution projection, pinned byte-for-byte.
 *
 * One admitted principal goes in; the audit record's declared identity shape
 * and the ledger row's declared subset come out. A field added, dropped,
 * renamed or re-valued fails here before either durable consumer can drift.
 */
import { describe, expect, it } from 'vitest'
import { attributionRecord } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-core'

/** Canonical bytes: keys sorted, no whitespace — the same rule the chain uses. */
function bytes(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(bytes).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${bytes(record[key])}`).join(',')}}`
}

const principal: Principal = {
  tenant: 'acme',
  keyId: 'key-7',
  principalId: 'user-7',
  principalType: 'user',
  credentialFamily: 'oidc',
  attributed: true,
  policyGeneration: 'gen-7',
  path: 'acme/eng/platform',
  roles: ['admin', 'reader'],
}

describe('the principal-attribution projection', () => {
  it('projects exactly the declared audit keys, byte for byte', () => {
    const record = attributionRecord(principal)
    expect(Object.keys(record).sort()).toEqual([
      'actor',
      'attributed',
      'credentialFamily',
      'keyId',
      'orgId',
      'policyGeneration',
      'principalPath',
      'principalType',
      'usage',
    ])
    expect(bytes(record)).toBe(bytes({
      actor: 'user-7',
      orgId: 'acme',
      principalType: 'user',
      keyId: 'key-7',
      credentialFamily: 'oidc',
      attributed: true,
      policyGeneration: 'gen-7',
      principalPath: 'acme/eng/platform',
      usage: {
        path: 'acme/eng/platform',
        pathVersion: 1,
        principalType: 'user',
        keyId: 'key-7',
        principalId: 'user-7',
        credentialFamily: 'oidc',
      },
    }))
  })

  it('declares exactly the ledger subset, byte for byte', () => {
    const usage = attributionRecord(principal).usage
    expect(Object.keys(usage).sort()).toEqual([
      'credentialFamily', 'keyId', 'path', 'pathVersion', 'principalId', 'principalType',
    ])
    expect(usage.pathVersion).toBe(1)
    expect(bytes(usage)).toBe(bytes({
      path: 'acme/eng/platform',
      pathVersion: 1,
      principalType: 'user',
      keyId: 'key-7',
      principalId: 'user-7',
      credentialFamily: 'oidc',
    }))
  })

  it('does not carry Principal.roles into any durable shape (§10 Q4)', () => {
    expect(bytes(attributionRecord(principal))).not.toContain('roles')
    expect(attributionRecord(principal)).not.toHaveProperty('roles')
    expect(attributionRecord(principal).usage).not.toHaveProperty('roles')
  })


  it('omits optional fields rather than writing explicit undefined', () => {
    const record = attributionRecord({ tenant: 'acme', roles: [] })
    expect(bytes(record)).toBe(bytes({
      actor: 'acme',
      orgId: 'acme',
      usage: {},
    }))
  })
})
