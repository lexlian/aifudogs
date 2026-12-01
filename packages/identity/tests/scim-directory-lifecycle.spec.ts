// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  GROUP_SCHEMA,
  SCIM_PATCH_OP_SCHEMA,
  ScimDirectory,
  USER_SCHEMA,
} from '@aifudogs/gateway-identity'

/**
 * The directory's CRUD and filter surface: the group half (which the existing
 * suite exercises only through `chainOf`), the filters an IdP actually sends,
 * wholesale replacement that clears omitted attributes, and the optional
 * attributes a provisioned user carries onto the principal chain.
 */

/** Build a PatchOp document. */
function patch(operations: readonly unknown[]): unknown {
  return { schemas: [SCIM_PATCH_OP_SCHEMA], Operations: operations }
}

/** A directory with a deterministic id generator and clock. */
function fixture() {
  let counter = 0
  let now = new Date('2026-06-01T00:00:00.000Z').getTime()
  return {
    directory: new ScimDirectory({
      id: () => `id-${++counter}`,
      now: () => new Date(now),
    }),
    advance(ms: number): void {
      now += ms
    },
  }
}

describe('the SCIM directory schemas', () => {
  it('exposes the schema each resource type follows', () => {
    const { directory } = fixture()
    expect(directory.userSchema.id).toBe(USER_SCHEMA.id)
    expect(directory.groupSchema.id).toBe(GROUP_SCHEMA.id)
  })
})

describe('the SCIM group directory', () => {
  it('reads a group by id and reports an unknown id', () => {
    const { directory } = fixture()
    const group = directory.createGroup({ displayName: 'platform', org: 'acme' })
    expect(directory.getGroup(group.id)?.displayName).toBe('platform')
    expect(directory.getGroup('missing')).toBeUndefined()
  })

  it('lists every group when no filter is sent', () => {
    const { directory } = fixture()
    directory.createGroup({ displayName: 'platform' })
    directory.createGroup({ displayName: 'payments' })
    expect(directory.listGroups()).toHaveLength(2)
  })

  it('filters groups by displayName, externalId, and id', () => {
    const { directory } = fixture()
    const platform = directory.createGroup({ displayName: 'platform', externalId: 'ext-1' })
    directory.createGroup({ displayName: 'payments', externalId: 'ext-2' })
    expect(directory.listGroups('displayName eq "platform"').map(group => group.id)).toEqual([platform.id])
    expect(directory.listGroups('externalId eq "ext-2"')).toHaveLength(1)
    expect(directory.listGroups(`id eq "${platform.id}"`)).toHaveLength(1)
    expect(directory.listGroups('displayName eq "missing"')).toHaveLength(0)
  })

  it('returns nothing for a group filter it cannot evaluate', () => {
    const { directory } = fixture()
    directory.createGroup({ displayName: 'platform' })
    expect(directory.listGroups('members co "x"')).toEqual([])
    expect(directory.listGroups('department eq "eng"')).toEqual([])
  })

  it('replaces a group and clears the members the request omits', () => {
    const { directory, advance } = fixture()
    const created = directory.createGroup({
      displayName: 'platform',
      members: [{ value: 'u-1' }],
      org: 'acme',
    })
    advance(1_000)
    const replaced = directory.replaceGroup(created.id, { displayName: 'platform-core' })
    expect(replaced).toMatchObject({ id: created.id, displayName: 'platform-core', members: [] })
    expect(replaced.meta.created).toBe(created.meta.created)
    expect(replaced.meta.lastModified).not.toBe(created.meta.lastModified)
  })

  it('refuses to replace a group the directory does not hold', () => {
    const { directory } = fixture()
    expect(() => directory.replaceGroup('missing', { displayName: 'x' })).toThrow(/no SCIM group/)
  })

  it('patches a group member list and refuses an unknown group', () => {
    const { directory } = fixture()
    const created = directory.createGroup({ displayName: 'platform' })
    const added = directory.patchGroup(created.id, patch([
      { op: 'add', path: 'members', value: { value: 'u-1' } },
    ]))
    expect(added.members).toEqual([{ value: 'u-1' }])
    const removed = directory.patchGroup(created.id, patch([
      { op: 'remove', path: 'members[value eq "u-1"]' },
    ]))
    expect(removed.members).toEqual([])
    expect(() => directory.patchGroup('missing', patch([]))).toThrow(/no SCIM group/)
  })

  it('deletes a group once', () => {
    const { directory } = fixture()
    const group = directory.createGroup({ displayName: 'platform' })
    expect(directory.deleteGroup(group.id)).toBe(true)
    expect(directory.deleteGroup(group.id)).toBe(false)
  })
})

describe('the SCIM user directory', () => {
  it('lists every user when no filter is sent', () => {
    const { directory } = fixture()
    directory.createUser({ userName: 'alice' })
    directory.createUser({ userName: 'bob' })
    expect(directory.listUsers()).toHaveLength(2)
  })

  it('filters users by active, externalId, and id', () => {
    const { directory } = fixture()
    const alice = directory.createUser({ userName: 'alice', externalId: 'ext-1' })
    directory.createUser({ userName: 'bob', active: false })
    expect(directory.listUsers('active eq false').map(user => user.userName)).toEqual(['bob'])
    expect(directory.listUsers('active eq true').map(user => user.userName)).toEqual(['alice'])
    expect(directory.listUsers('externalId eq "ext-1"').map(user => user.id)).toEqual([alice.id])
    expect(directory.listUsers(`id eq "${alice.id}"`)).toHaveLength(1)
  })

  it('carries every optional attribute a provisioned user sends', () => {
    const { directory } = fixture()
    const user = directory.createUser({
      userName: 'alice',
      externalId: 'ext-1',
      displayName: 'Alice',
      active: false,
      entitlements: [{ value: 'tier-flagship' }],
      roles: [{ value: 'developer' }],
      org: 'acme',
      department: 'eng',
      team: 'platform',
      project: 'gateway',
      application: 'console',
    })
    expect(user).toMatchObject({
      externalId: 'ext-1',
      displayName: 'Alice',
      active: false,
      entitlements: [{ value: 'tier-flagship' }],
      roles: [{ value: 'developer' }],
      org: 'acme',
      department: 'eng',
      team: 'platform',
      project: 'gateway',
      application: 'console',
    })
  })

  it('replaces a user and clears the mutable attributes the request omits', () => {
    const { directory, advance } = fixture()
    const created = directory.createUser({
      userName: 'alice',
      displayName: 'Alice',
      emails: [{ value: 'alice@example.com' }],
      groups: [{ value: 'g-1' }],
      active: false,
    })
    advance(1_000)
    const replaced = directory.replaceUser(created.id, { userName: 'alice' })
    expect(replaced).toMatchObject({ id: created.id, userName: 'alice', active: true, emails: [], groups: [] })
    expect('displayName' in replaced).toBe(false)
    expect(replaced.meta.created).toBe(created.meta.created)
    expect(() => directory.replaceUser('missing', { userName: 'x' })).toThrow(/no SCIM user/)
  })

  it('resolves a service account onto the chain with its project and application', () => {
    const { directory } = fixture()
    const user = directory.createUser({
      userName: 'worker',
      roles: [{ value: 'service_account' }],
      org: 'acme',
      department: 'eng',
      team: 'platform',
      project: 'gateway',
      application: 'console',
    })
    expect(directory.chainOf(user)).toEqual({
      principalId: user.id,
      principalType: 'service_account',
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'console',
      roles: ['service_account'],
    })
  })

  it('skips a group that carries no value for the attribute', () => {
    const { directory } = fixture()
    const bare = directory.createGroup({ displayName: 'bare' })
    const eng = directory.createGroup({ displayName: 'eng', department: 'eng' })
    const user = directory.createUser({
      userName: 'alice',
      org: 'acme',
      groups: [{ value: bare.id }, { value: eng.id }],
    })
    expect(directory.chainOf(user)?.departmentId).toBe('eng')
  })
})
