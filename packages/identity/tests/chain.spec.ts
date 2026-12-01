// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { FederatedClaims } from '../src/principal.ts'
import { buildChain } from '../src/principal.ts'

/**
 * The chain builder is the one projection.
 *
 * Every credential family supplies facts; the builder fills the materialized
 * path once and arranges the fields. A family cannot omit a field by writing
 * its own spread.
 */

const base = {
  keyId: 'key-1',
  principalId: 'user-1',
  principalType: 'user' as const,
  roles: ['developer'],
}

describe('the chain builder', () => {
  it('derives the fixed-level path when the credential carries none', () => {
    const chain = buildChain({
      ...base,
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'console',
    })
    expect(chain.path).toBe('acme/eng/platform/gateway/console')
  })

  it('keeps a custom path and does not rewrite it', () => {
    const chain = buildChain({ ...base, orgId: 'acme', path: 'acme/eu' })
    expect(chain.path).toBe('acme/eu')
  })

  it('names the UUID leaf of a paired path as the org unit', () => {
    const eng = '11111111-1111-4111-8111-111111111111'
    const path = `acme/engineering/${eng}`
    const chain = buildChain({ ...base, orgId: 'acme', orgUnitId: eng, path })
    expect(chain.path).toBe(path)
    expect(chain.orgUnitId).toBe(eng)
    // A display segment is not the node id, so it cannot satisfy the invariant.
    expect(() => buildChain({ ...base, orgId: 'acme', orgUnitId: 'engineering', path }))
      .toThrow(/names the org unit/)
  })

  it('carries the optional credential facts exactly once', () => {
    const chain = buildChain({
      ...base,
      orgId: 'acme',
      budgetTagId: 'batch',
      dataRegion: 'eu-west',
    })
    expect(chain).toMatchObject({ budgetTagId: 'batch', dataRegion: 'eu-west', roles: ['developer'] })
  })

  it('accepts every family’s claim shape', () => {
    const claims: FederatedClaims = {
      principalId: 'svc',
      principalType: 'service_account',
      orgId: 'acme',
      departmentId: 'eng',
      roles: ['worker'],
    }
    const chain = buildChain({ ...claims, keyId: 'service_account:svc' })
    expect(chain).toMatchObject({
      keyId: 'service_account:svc',
      principalId: 'svc',
      principalType: 'service_account',
      path: 'acme/eng',
    })
  })
})
