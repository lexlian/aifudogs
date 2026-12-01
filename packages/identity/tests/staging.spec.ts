// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  Argon2idHasher,
  LocalIdentity,
  VirtualKeyStore,
  cidrMatcher,
  offlineRevocationCheck,
  parseCidr,
  resolvePrincipal,
  spiffeWorkloadVerifier,
} from '@aifudogs/gateway-identity'
import type {
  FederatedClaims,
  FederatedVerifier,
  OrgTree,
  ScimSnapshot,
} from '@aifudogs/gateway-identity'

/**
 * The credential-staging decision (D-credential-staging) and the open-tree
 * path decision (D26): an address narrows a credential, a workload proves
 * itself with mTLS, a revoked assertion is refused offline, and a
 * tenant-defined path is validated against the tree the bundle installs.
 */

const hasher = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })

/** A tree with the five seeded kinds. */
const tree: OrgTree = {
  orgId: 'acme',
  departments: [{ id: 'eng', teams: [{ id: 'platform', projects: [{ id: 'gateway', applications: [{ id: 'console' }] }] }] }],
}

/** A resolver map from token to claims. */
function verifier(claims: FederatedClaims | undefined): FederatedVerifier {
  return { async verify() { return claims } }
}

const claims: FederatedClaims = {
  principalId: 'user-1',
  principalType: 'user',
  orgId: 'acme',
  departmentId: 'eng',
  teamId: 'platform',
  projectId: 'gateway',
  applicationId: 'console',
  roles: ['developer'],
}

describe('address conditions (D-credential-staging)', () => {
  it('matches IPv4 and IPv6 CIDR networks', () => {
    const matcher = cidrMatcher(['10.0.0.0/8', '2001:db8::/32', '192.0.2.7'])
    expect(matcher('10.1.2.3')).toBe(true)
    expect(matcher('2001:db8::1')).toBe(true)
    expect(matcher('192.0.2.7')).toBe(true)
    expect(matcher('192.0.2.8')).toBe(false)
    expect(matcher('2001:db9::1')).toBe(false)
  })

  it('parses a bare address as an explicit one-host rule', () => {
    expect(parseCidr('192.0.2.7')).toMatchObject({ family: 4, prefix: 32 })
    expect(parseCidr('2001:db8::1')).toMatchObject({ family: 6, prefix: 128 })
  })

  it('fails loudly on a malformed allowlist entry', () => {
    expect(() => cidrMatcher(['10.0.0.0/33'])).toThrow(/not a valid address or CIDR/)
  })

  it('denies an address outside the network even with a valid key', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    const issued = await store.issue({ orgId: 'acme', departmentId: 'eng', teamId: 'platform', projectId: 'gateway', applicationId: 'console' })
    const outside = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      {
        keys: store,
        tree,
        ipAllowed: cidrMatcher(['10.0.0.0/8']),
        clientAddress: '192.0.2.10',
      },
    )
    expect(outside).toBeUndefined()
    const inside = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      {
        keys: store,
        tree,
        ipAllowed: cidrMatcher(['10.0.0.0/8']),
        clientAddress: '10.1.2.3',
      },
    )
    expect(inside?.attributed).toBe(true)
  })

  it('never authenticates on the address alone', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    expect(await resolvePrincipal(
      { family: 'ip', address: '10.1.2.3' },
      { keys: store, tree, ipAllowed: cidrMatcher(['10.0.0.0/8']), clientAddress: '10.1.2.3' },
    )).toBeUndefined()
  })
})

describe('materialized paths (D26)', () => {
  it('resolves a custom-kind path the bundle carries, and denies one it does not', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    const issued = await store.issue({
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'console',
      path: 'acme/eu/gateway',
    })
    const withPaths = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      { keys: store, tree: { orgId: 'acme', paths: ['acme/eu/gateway'] } },
    )
    expect(withPaths?.chain.path).toBe('acme/eu/gateway')

    const unknown = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      { keys: store, tree: { orgId: 'acme', paths: ['acme/us/gateway'] } },
    )
    expect(unknown).toBeUndefined()
  })

  it('carries the path from federated claims', async () => {
    const store = new VirtualKeyStore({ hasher, records: [] })
    const resolution = await resolvePrincipal(
      { family: 'oidc', token: 'x' },
      {
        keys: store,
        tree: { orgId: 'acme', paths: ['acme/eu/gateway'] },
        oidc: verifier({ ...claims, path: 'acme/eu/gateway' }),
      },
    )
    expect(resolution?.chain.path).toBe('acme/eu/gateway')
  })
})

describe('workload identity (D-credential-staging)', () => {
  it('maps a verified id through the directory and refuses it when the flag is off', async () => {
    const workload = spiffeWorkloadVerifier({
      trustDomain: 'acme.internal',
      claimsFor: id => id === 'spiffe://acme.internal/ns/payments/sa/worker'
        ? {
          principalId: 'worker-payments',
          orgId: 'acme',
          path: 'acme/eng/platform',
          roles: ['worker'],
        }
        : undefined,
    })
    const store = new VirtualKeyStore({ hasher, records: [] })
    const resolution = await resolvePrincipal(
      { family: 'workload', token: 'spiffe://acme.internal/ns/payments/sa/worker' },
      {
        keys: store,
        tree: { orgId: 'acme', paths: ['acme/eng/platform'] },
        workload,
      },
    )
    expect(resolution?.family).toBe('workload')
    expect(resolution?.chain.principalId).toBe('worker-payments')

    // The flag being off means the verifier is absent, so the family denies.
    expect(await resolvePrincipal(
      { family: 'workload', token: 'spiffe://acme.internal/ns/payments/sa/worker' },
      { keys: store, tree: { orgId: 'acme', paths: ['acme/eng/platform'] } },
    )).toBeUndefined()

    expect(await workload.verify('spiffe://evil.internal/ns/payments/sa/worker')).toBeUndefined()
  })
})

describe('offline service-account revocation (D-credential-staging)', () => {
  it('refuses a revoked jti without a control-plane round trip and drops expired rows', () => {
    const now = () => new Date('2026-06-01T12:00:00Z')
    const check = offlineRevocationCheck({
      epoch: 7,
      revoked: [
        { jti: 'live', expiresAt: '2026-06-01T13:00:00Z' },
        { jti: 'expired', expiresAt: '2026-06-01T11:00:00Z' },
      ],
    }, now)
    expect(check('live')).toBe(true)
    expect(check('expired')).toBe(false)
    expect(check('never-revoked')).toBe(false)
  })
})

describe('the SCIM snapshot at admission (D-scim-surface)', () => {
  it('denies an inactive provisioned user and keeps an unknown user on the IdP mapping', async () => {
    const snapshot: ScimSnapshot = {
      users: [{
        id: 'u1',
        userName: 'user-1',
        active: false,
        org: 'acme',
        department: 'eng',
        team: 'platform',
        project: 'gateway',
        application: 'console',
        emails: [],
        groups: [],
        meta: { resourceType: 'User', created: '2026-01-01T00:00:00Z', lastModified: '2026-01-01T00:00:00Z' },
      }],
      groups: [],
    }
    const identity = new LocalIdentity({ document: { version: 1, org: tree, keys: [] }, hasher, oidc: verifier(claims) })
    identity.installSnapshot([], tree, 'gen-2', snapshot)
    expect(await identity.authenticate({ authorization: 'Bearer token' })).toBeUndefined()

    const unknown = new LocalIdentity({
      document: { version: 1, org: tree, keys: [] },
      hasher,
      oidc: verifier({ ...claims, principalId: 'not-provisioned' }),
    })
    unknown.installSnapshot([], tree, 'gen-2', snapshot)
    const resolution = await unknown.authenticate({ authorization: 'Bearer token' })
    expect(resolution?.chain.principalId).toBe('not-provisioned')
  })
})
