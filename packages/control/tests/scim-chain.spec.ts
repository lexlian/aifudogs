// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ScimDirectory } from '@aifudogs/gateway-identity'
import type { FederatedClaims, ScimSnapshot } from '@aifudogs/gateway-identity'
import { scimChainResolver } from '@aifudogs/gateway-control'

/** A provisioned user's chain is the directory's, not the IdP's guess. */

/** The IdP's mapping for a user it authenticated. */
const IDP: FederatedClaims = {
  principalId: 'alice',
  principalType: 'user',
  orgId: 'acme',
}

/** A directory with one group and one member. */
function provisioned(): ScimSnapshot {
  const directory = new ScimDirectory()
  const group = directory.createGroup({ displayName: 'platform', org: 'acme', department: 'eng', team: 'core' })
  directory.createUser({
    userName: 'alice',
    externalId: 'kc-alice',
    groups: [{ value: group.id }],
  })
  return directory.snapshot()
}

/** A store that answers with one snapshot, or none. */
function source(snapshot: ScimSnapshot | undefined): { loadScim: () => Promise<ScimSnapshot | undefined> } {
  return { loadScim: async () => snapshot }
}

describe('the SCIM sign-in chain', () => {
  it('keeps the IdP mapping when the tenant has no directory', async () => {
    const resolve = scimChainResolver(source(undefined))
    expect(await resolve(IDP)).toEqual(IDP)
  })

  it('resolves a provisioned user through the group that holds it', async () => {
    const resolve = scimChainResolver(source(provisioned()))
    const chain = await resolve(IDP)
    expect(chain).toMatchObject({
      // The IdP proved the identity; the directory supplied the authority.
      principalId: 'alice',
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'core',
    })
  })

  it('joins on the IdP external id when the login name differs', async () => {
    const directory = new ScimDirectory()
    directory.createGroup({ displayName: 'platform', org: 'acme', department: 'eng' })
    const group = directory.listGroups()[0]!
    directory.createUser({ userName: 'alice@corp', externalId: 'alice', groups: [{ value: group.id }] })
    const resolve = scimChainResolver(source(directory.snapshot()))
    expect(await resolve({ ...IDP, principalId: 'alice' })).toMatchObject({ departmentId: 'eng' })
  })

  it('denies a provisioned user with no organization anywhere, even when the IdP claims one', async () => {
    const directory = new ScimDirectory()
    directory.createUser({ userName: 'alice' })
    const resolve = scimChainResolver(source(directory.snapshot()))
    // The IdP says acme; the provisioned record has no org and no group. That
    // is an incomplete mapping, and it denies rather than falling back.
    expect(await resolve(IDP)).toBeUndefined()
  })

  it('denies an inactive provisioned user, exactly as the data plane does', async () => {
    const directory = new ScimDirectory()
    directory.createGroup({ displayName: 'platform', org: 'acme', department: 'eng' })
    const group = directory.listGroups()[0]!
    directory.createUser({
      userName: 'alice',
      active: false,
      groups: [{ value: group.id }],
    })
    const resolve = scimChainResolver(source(directory.snapshot()))
    // The chain is complete, but provisioning says the account is disabled:
    // the control plane must not mint an admin session the data plane refuses.
    expect(await resolve(IDP)).toBeUndefined()
  })

  it('keeps the IdP mapping for a user the directory does not know', async () => {
    const directory = new ScimDirectory()
    directory.createUser({ userName: 'bob' })
    const resolve = scimChainResolver(source(directory.snapshot()))
    expect(await resolve(IDP)).toEqual(IDP)
  })

  it('carries the provisioned roles into the chain', async () => {
    const directory = new ScimDirectory()
    directory.createGroup({ displayName: 'platform', org: 'acme' })
    const group = directory.listGroups()[0]!
    directory.createUser({
      userName: 'alice',
      groups: [{ value: group.id }],
      roles: [{ value: 'admin' }],
    })
    const resolve = scimChainResolver(source(directory.snapshot()))
    const chain = await resolve(IDP)
    expect(chain?.roles).toEqual(['admin'])
    expect(chain?.orgId).toBe('acme')
  })
})
