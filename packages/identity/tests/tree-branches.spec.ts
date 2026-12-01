// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LocalIdentity,
  VirtualKeyStore,
  cidrMatcher,
  ensureOrgTreePath,
  ensureOrgUnit,
  migrateIdentityDocument,
  offlineRevocationCheck,
  orgTreeFromRecords,
  orgTreeFromRecordsIsolated,
  parseCidr,
} from '@aifudogs/gateway-identity'
import type { KeyHasher, OrgTree, VirtualKeyRecord } from '@aifudogs/gateway-identity'

/**
 * The identity facts that were never exercised at their public seams: the
 * tree builders (both the signed-bundle reader and the CLI writers), the v1 →
 * v2 document migration and path normalisation, CIDR rejection/matching, and
 * the absent revocation snapshot. Every case asserts the result a caller sees
 * — the tree, a parsed network, a refusal, or a migrated document — not that
 * a line ran.
 */

const hasher: KeyHasher = {
  salt: () => '00112233445566778899aabbccddeeff',
  derive: async (secret, salt) => Buffer.from(`${salt}:${secret}`).toString('hex').padEnd(64, '0').slice(0, 64),
}

/** A stored key record, built through the real store with a cheap hasher. */
async function keyRecord(
  orgId: string,
  options: { readonly id?: string; readonly path?: string; readonly orgUnitId?: string } = {},
): Promise<VirtualKeyRecord> {
  const store = new VirtualKeyStore({
    hasher,
    keyId: () => options.id ?? 'key000',
    secret: () => '0123456789abcdefghijkl',
  })
  const issued = await store.issue({
    name: 'key',
    orgId,
    ...(options.orgUnitId === undefined ? {} : { orgUnitId: options.orgUnitId }),
    ...(options.path === undefined ? {} : { path: options.path }),
  })
  return issued.record
}

describe('building a tree from a signed identity bundle', () => {
  it('returns no tree for an empty bundle', () => {
    expect(orgTreeFromRecords([])).toBeUndefined()
  })

  it('rebuilds every ancestor and de-duplicates shared paths', async () => {
    const first = await keyRecord('acme', { id: 'key-1', path: 'acme/eu/team-1/svc-1' })
    const second = await keyRecord('acme', { id: 'key-2', path: 'acme/eu/team-1/svc-2' })
    expect(orgTreeFromRecords([first, second])).toEqual({
      orgId: 'acme',
      units: [
        { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
        { id: 'eu', kind: 'unit', name: 'eu', path: 'acme/eu', parentId: 'acme' },
        { id: 'team-1', kind: 'unit', name: 'team-1', path: 'acme/eu/team-1', parentId: 'eu' },
        { id: 'svc-1', kind: 'unit', name: 'svc-1', path: 'acme/eu/team-1/svc-1', parentId: 'team-1' },
        { id: 'svc-2', kind: 'unit', name: 'svc-2', path: 'acme/eu/team-1/svc-2', parentId: 'team-1' },
      ],
    })
  })

  it('keeps only the root when keys name no node', async () => {
    const withoutPath = await keyRecord('acme', { id: 'key-1' })
    const withEmptyPath = await keyRecord('acme', { id: 'key-2', path: '' })
    expect(orgTreeFromRecords([withoutPath, withEmptyPath])).toEqual({
      orgId: 'acme',
      units: [{ id: 'acme', kind: 'org', name: 'acme', path: 'acme' }],
    })
  })

  it('refuses a bundle that spans organizations, naming both', async () => {
    const acme = await keyRecord('acme', { id: 'key-1' })
    const globex = await keyRecord('globex', { id: 'key-2' })
    expect(() => orgTreeFromRecords([acme, globex]))
      .toThrow(/spans 2 organizations \(acme, globex\); one data plane serves one organization/)
  })

  it('refuses a bundle served by the wrong data plane', async () => {
    const record = await keyRecord('acme', { id: 'key-1' })
    expect(() => orgTreeFromRecords([record], 'globex'))
      .toThrow(/belongs to "acme", but this data plane serves "globex"/)
    expect(orgTreeFromRecords([record], 'acme')?.orgId).toBe('acme')
  })

  it('refuses a path that does not start with the bundle organization', async () => {
    const record = await keyRecord('acme', { id: 'key-7', path: 'globex/eu' })
    expect(() => orgTreeFromRecords([record])).toThrow(/key "key-7" carries the malformed path "globex\/eu"/)
  })

  it.each(['acme/', 'acme/eu//svc'])('refuses the malformed path %s', async (path) => {
    const record = await keyRecord('acme', { id: 'key-8', path })
    expect(() => orgTreeFromRecords([record])).toThrow(/carries the malformed path/)
  })
})

describe('isolating a malformed key path in a signed bundle', () => {
  it('installs the well-formed records and reports the bad one', async () => {
    const good = await keyRecord('acme', { id: 'key-good', path: 'acme/eu/team-1/svc-1' })
    const bad = await keyRecord('acme', { id: 'key-bad', path: 'not-an-org/eu' })
    const reported: Array<{ id: string; path: string; message: string }> = []
    const isolated = orgTreeFromRecordsIsolated([good, bad], 'acme', issue => reported.push(issue))

    expect(isolated.records.map(record => record.id)).toEqual(['key-good'])
    expect(reported).toEqual([{
      id: 'key-bad',
      path: 'not-an-org/eu',
      message: 'the key "key-bad" carries the malformed path "not-an-org/eu"',
    }])
    expect(isolated.tree?.units).toContainEqual({
      id: 'svc-1', kind: 'unit', name: 'svc-1', path: 'acme/eu/team-1/svc-1', parentId: 'team-1',
    })
  })

  it('returns an empty set and no tree when the bundle is empty', () => {
    expect(orgTreeFromRecordsIsolated([], 'acme', () => {
      throw new Error('never called')
    })).toEqual({ records: [], tree: undefined })
  })

  it('still refuses a set in which every key has a malformed path', async () => {
    const first = await keyRecord('acme', { id: 'key-1', path: 'wrong/one' })
    const second = await keyRecord('acme', { id: 'key-2', path: 'acme//two' })
    const reported: string[] = []
    expect(() => orgTreeFromRecordsIsolated([first, second], 'acme', issue => reported.push(issue.id)))
      .toThrow(/every key in the identity bundle \(2\) carries a malformed org path/)
    expect(reported).toEqual(['key-1', 'key-2'])
  })

  it('keeps the organization checks fail-closed, not per-key', async () => {
    const acme = await keyRecord('acme', { id: 'key-1' })
    const globex = await keyRecord('globex', { id: 'key-2' })
    expect(() => orgTreeFromRecordsIsolated([acme, globex], undefined, () => {}))
      .toThrow(/spans 2 organizations/)
    expect(() => orgTreeFromRecordsIsolated([acme], 'globex', () => {}))
      .toThrow(/belongs to "acme", but this data plane serves "globex"/)
  })
})

describe('extending a tree with ensureOrgUnit', () => {
  const tree: OrgTree = { orgId: 'acme' }

  it('creates the root and the first node when the tree has no units', () => {
    const { tree: next, path } = ensureOrgUnit(tree, { kind: 'division', name: 'eu' })
    expect(path).toBe('acme/eu')
    expect(next.units).toEqual([
      { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
      { id: 'eu', kind: 'division', name: 'eu', path: 'acme/eu', parentId: 'acme' },
    ])
    expect(tree.units).toBeUndefined()
  })

  it('uses an explicit parent path and records that parent’s id', () => {
    const parent = ensureOrgUnit(tree, { kind: 'dept', name: 'eng' })
    const child = ensureOrgUnit(parent.tree, { kind: 'team', name: 'platform', parentPath: parent.path })
    expect(child.path).toBe('acme/eng/platform')
    expect(child.tree.units).toContainEqual({
      id: 'platform', kind: 'team', name: 'platform', path: 'acme/eng/platform', parentId: 'eng',
    })
  })

  it('treats an empty parent path as the organization root', () => {
    const { tree: next, path } = ensureOrgUnit(tree, { kind: 'dept', name: 'eng', parentPath: '' })
    expect(path).toBe('acme/eng')
    expect(next.units?.find(unit => unit.id === 'eng')).toMatchObject({ parentId: 'acme' })
  })

  it('is idempotent for a node that already exists', () => {
    const first = ensureOrgUnit(tree, { kind: 'dept', name: 'eng' })
    const second = ensureOrgUnit(first.tree, { kind: 'dept', name: 'eng' })
    expect(second.tree).toBe(first.tree)
    expect(second.path).toBe('acme/eng')
  })

  it('refuses a parent path outside the organization', () => {
    expect(() => ensureOrgUnit(tree, { kind: 'dept', name: 'eng', parentPath: 'globex/eng' }))
      .toThrow(/parent path "globex\/eng" is not under "acme"/)
  })

  it('refuses a parent path that names no node in the tree', () => {
    const { tree: next } = ensureOrgUnit(tree, { kind: 'dept', name: 'eng' })
    expect(() => ensureOrgUnit(next, { kind: 'team', name: 'platform', parentPath: 'acme/missing' }))
      .toThrow(/parent path "acme\/missing" names no node in the tree/)
  })
})

describe('extending a tree with ensureOrgTreePath', () => {
  const tree: OrgTree = { orgId: 'acme' }

  it('creates the ancestors with their known kinds and stays idempotent', () => {
    const first = ensureOrgTreePath(tree, 'acme/eng/platform/svc-1', ['dept', 'team'])
    expect(first.units).toEqual([
      { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
      { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
      { id: 'platform', kind: 'team', name: 'platform', path: 'acme/eng/platform', parentId: 'eng' },
      { id: 'svc-1', kind: 'unit', name: 'svc-1', path: 'acme/eng/platform/svc-1', parentId: 'platform' },
    ])
    const again = ensureOrgTreePath(first, 'acme/eng/platform/svc-1', ['dept', 'team'])
    expect(again.units).toHaveLength(4)
    expect(again.units).toEqual(first.units)
  })

  it('refuses a path outside the organization', () => {
    expect(() => ensureOrgTreePath(tree, 'globex/eng'))
      .toThrow(/path "globex\/eng" is not under "acme"/)
  })

  it.each(['acme//eng', 'acme/eng/'])('refuses the malformed path %s', (path) => {
    expect(() => ensureOrgTreePath(tree, path)).toThrow(/is not a well-formed org path/)
  })
})

/** The legacy key fields a v1 record carried alongside the four fixed ids. */
interface LegacyFields {
  readonly departmentId?: string
  readonly teamId?: string
  readonly projectId?: string
  readonly applicationId?: string
  readonly path?: string
}

/** Project a stored record back to the plaintext-free v1 shape. */
function asLegacy(record: VirtualKeyRecord, fields: LegacyFields = {}) {
  return {
    id: record.id,
    name: record.name,
    environment: record.environment,
    principalId: record.principalId,
    principalType: record.principalType,
    orgId: record.orgId,
    disabled: record.disabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    secrets: record.secrets,
    ...fields,
  }
}

describe('migrating a version 1 document', () => {
  it('turns the nested tree and the four fixed ids into nodes, keys and an address condition', async () => {
    const nested = await keyRecord('acme', { id: 'key-1' })
    const byPath = await keyRecord('acme', { id: 'key-2' })
    const migrated = migrateIdentityDocument({
      version: 1,
      org: {
        orgId: 'acme',
        departments: [{
          id: 'eng',
          teams: [{ id: 'platform', projects: [{ id: 'gateway', applications: [{ id: 'console' }] }] }],
        }],
        paths: ['org/acme/department/eu/team/mlops'],
      },
      keys: [
        asLegacy(nested, { departmentId: 'eng', teamId: 'platform', projectId: 'gateway', applicationId: 'console' }),
        asLegacy(byPath, { path: 'org/acme/department/eu/team/mlops' }),
      ],
      ip: { allow: ['10.0.0.0/8'] },
    }, 'unused')

    expect(migrated.version).toBe(2)
    expect(migrated.org.orgId).toBe('acme')
    expect(migrated.org.units).toContainEqual({ id: 'acme', kind: 'org', name: 'acme', path: 'acme' })
    expect(migrated.org.units).toContainEqual({ id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' })
    expect(migrated.org.units).toContainEqual({ id: 'platform', kind: 'team', name: 'platform', path: 'acme/eng/platform', parentId: 'eng' })
    expect(migrated.org.units).toContainEqual({ id: 'gateway', kind: 'project', name: 'gateway', path: 'acme/eng/platform/gateway', parentId: 'platform' })
    expect(migrated.org.units).toContainEqual({ id: 'console', kind: 'app', name: 'console', path: 'acme/eng/platform/gateway/console', parentId: 'gateway' })
    expect(migrated.org.units).toContainEqual({ id: 'eu', kind: 'unit', name: 'eu', path: 'acme/eu', parentId: 'acme' })
    expect(migrated.org.units).toContainEqual({ id: 'mlops', kind: 'unit', name: 'mlops', path: 'acme/eu/mlops', parentId: 'eu' })
    expect(migrated.keys.map(key => ({ orgUnitId: key.orgUnitId, path: key.path }))).toEqual([
      { orgUnitId: 'console', path: 'acme/eng/platform/gateway/console' },
      { orgUnitId: 'mlops', path: 'acme/eu/mlops' },
    ])
    expect(migrated.ip).toEqual({ allow: ['10.0.0.0/8'] })
  })

  it('uses the fallback organization and converts a legacy materialized path to ids', async () => {
    const record = await keyRecord('acme', { id: 'key-3' })
    const migrated = migrateIdentityDocument({
      version: 1,
      org: { paths: ['org/acme/department/eu'] },
      keys: [asLegacy(record, { path: 'org/acme/department/eu/team/team-1' })],
    }, 'acme')

    expect(migrated.org.orgId).toBe('acme')
    expect(migrated.org.units).toContainEqual({ id: 'team-1', kind: 'unit', name: 'team-1', path: 'acme/eu/team-1', parentId: 'eu' })
    expect(migrated.keys[0]).toMatchObject({ orgUnitId: 'team-1', path: 'acme/eu/team-1' })
    expect(migrated.ip).toBeUndefined()
  })

  it('renders only the fixed ids a key actually declares', async () => {
    const bare = await keyRecord('acme', { id: 'key-4' })
    const departmentOnly = await keyRecord('acme', { id: 'key-5' })
    const migrated = migrateIdentityDocument({
      version: 1,
      org: { orgId: 'acme' },
      keys: [asLegacy(bare), asLegacy(departmentOnly, { departmentId: 'eng' })],
    }, 'unused')

    expect(migrated.keys.map(key => ({ orgUnitId: key.orgUnitId, path: key.path }))).toEqual([
      { orgUnitId: 'acme', path: 'acme' },
      { orgUnitId: 'eng', path: 'acme/eng' },
    ])
  })

  it('refuses a legacy path that belongs to another organization', async () => {
    const record = await keyRecord('acme', { id: 'key-6' })
    expect(() => migrateIdentityDocument({
      version: 1,
      org: { orgId: 'acme', paths: ['org/globex/eu'] },
      keys: [],
    }, 'unused')).toThrow(/legacy path "org\/globex\/eu" belongs to "globex", not "acme"/)
    expect(() => migrateIdentityDocument({
      version: 1,
      org: { orgId: 'acme' },
      keys: [asLegacy(record, { path: 'org/globex/eu' })],
    }, 'unused')).toThrow(/belongs to "globex", not "acme"/)
  })

  it('refuses a legacy tree path with an empty segment', () => {
    expect(() => migrateIdentityDocument({
      version: 1,
      org: { orgId: 'acme', departments: [{ id: '' }] },
      keys: [],
    }, 'unused')).toThrow(/legacy org tree names the malformed path "acme\/"/)
  })
})

/** The files created by the normalisation cases, removed after each test. */
const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function identityFile(document: unknown): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-tree-branches-'))
  directories.push(directory)
  const path = join(directory, 'identity.json')
  await writeFile(path, JSON.stringify(document))
  return path
}

describe('normalising a version 2 document on load', () => {
  it('rebuilds unit and key paths from the parent chain', async () => {
    const record = await keyRecord('acme', { id: 'key-9', orgUnitId: 'eng', path: 'org/acme/department/eng' })
    const identity = await LocalIdentity.load(await identityFile({
      version: 2,
      org: {
        orgId: 'acme',
        units: [
          { id: 'acme', kind: 'org', name: 'acme', path: 'org/acme' },
          { id: 'eng', kind: 'dept', name: 'eng', path: 'org/acme/department/eng', parentId: 'acme' },
        ],
      },
      keys: [record],
    }), { hasher })

    expect(identity.toDocument().org.units).toEqual([
      { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
      { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
    ])
    expect(identity.toDocument().keys[0]?.path).toBe('acme/eng')
  })

  it('rewrites a key path from the parent chain when the record has no unit id', async () => {
    const record = await keyRecord('acme', { id: 'key-10', path: 'old/eng' })
    const identity = await LocalIdentity.load(await identityFile({
      version: 2,
      org: {
        orgId: 'acme',
        units: [
          { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
          { id: 'eng', kind: 'dept', name: 'eng', path: 'old/eng', parentId: 'acme' },
        ],
      },
      keys: [record],
    }), { hasher })

    // The record keeps its missing unit id: the path is the authority, and
    // normalisation only rewrites the path it can prove from the parent chain.
    expect(identity.toDocument().keys[0]?.path).toBe('acme/eng')
    expect(identity.toDocument().keys[0]?.orgUnitId).toBeUndefined()
  })

  it('leaves a cyclic or parentless unit path alone', async () => {
    const identity = await LocalIdentity.load(await identityFile({
      version: 2,
      org: {
        orgId: 'acme',
        units: [
          { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
          { id: 'a', kind: 'unit', name: 'a', path: 'old/a', parentId: 'b' },
          { id: 'b', kind: 'unit', name: 'b', path: 'old/b', parentId: 'a' },
          { id: 'orphan', kind: 'unit', name: 'orphan', path: 'old/orphan' },
        ],
      },
      keys: [],
    }), { hasher })

    expect(identity.toDocument().org.units?.map(unit => unit.path)).toEqual(['acme', 'old/a', 'old/b', 'old/orphan'])
  })

  it('keeps the last-known-good set when a reload writes a document with no tree', async () => {
    const record = await keyRecord('acme', { id: 'key011', path: 'acme/eng', orgUnitId: 'eng' })
    const path = await identityFile({
      version: 2,
      org: {
        orgId: 'acme',
        units: [
          { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
          { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
        ],
      },
      keys: [record],
    })
    const identity = await LocalIdentity.load(path, { hasher })

    await writeFile(path, JSON.stringify({ version: 2, keys: [] }))
    const future = new Date(Date.now() + 60_000)
    await utimes(path, future, future)

    expect(await identity.authenticate({ 'x-api-key': 'sk-gw-live-key011.0123456789abcdefghijkl' })).toBeDefined()
    expect(identity.generation).toBe('local:0')
  })
})

describe('CIDR parsing and matching', () => {
  it.each([
    ['1.2.3', 'too few octets'],
    ['1.2.3.nope', 'non-numeric octet'],
    ['1.2.3.256', 'octet above 255'],
    ['nope', 'not an address'],
    ['nope/8', 'bad network address'],
    ['10.0.0.0/x', 'non-numeric prefix'],
    ['10.0.0.0/-1', 'negative prefix'],
    ['2001:db8::/129', 'IPv6 prefix out of range'],
    ['1::2::3', 'two compressions'],
    ['1:2:3:4:5:6:7', 'seven groups'],
    ['1:2:3:4:5:6:7:8:9', 'nine groups'],
    ['1:2:3:4:5:6:7::8', 'compressed form with no missing group'],
    ['gggg::1', 'non-hexadecimal group'],
  ])('refuses %s (%s) at parse time and at matcher construction', (entry) => {
    expect(parseCidr(entry)).toBeUndefined()
    expect(() => cidrMatcher([entry])).toThrow(/not a valid address or CIDR/)
  })

  it('accepts compressed, zoned and fully expanded IPv6 forms', () => {
    expect(parseCidr('::')).toMatchObject({ family: 6, prefix: 128 })
    expect(parseCidr('fe80::1%eth0')).toMatchObject({ family: 6, prefix: 128 })
    expect(parseCidr('2001:0db8:0000:0000:0000:0000:0000:0001')).toMatchObject({ family: 6, prefix: 128 })
  })

  it('matches a /0 network but never an address of another family or a malformed one', () => {
    expect(cidrMatcher(['0.0.0.0/0'])('203.0.113.9')).toBe(true)
    const ipv4Only = cidrMatcher(['10.0.0.0/8'])
    expect(ipv4Only('::ffff:10.1.2.3')).toBe(false)
    expect(ipv4Only('not-an-address')).toBe(false)
    expect(cidrMatcher([])('10.1.2.3')).toBe(false)
  })
})

describe('offline service-account revocation', () => {
  it('never revokes when the bundle carries no snapshot', () => {
    const check = offlineRevocationCheck(undefined, () => new Date('2026-06-01T12:00:00Z'))
    expect(check('live')).toBe(false)
    expect(check('revoked-elsewhere')).toBe(false)
  })

  it('keeps an unexpired revocation and drops one whose expiry has passed', () => {
    const check = offlineRevocationCheck({
      epoch: 2,
      revoked: [
        { jti: 'live', principalId: 'svc-1', expiresAt: '2026-06-01T13:00:00Z' },
        { jti: 'expired', expiresAt: '2026-06-01T11:00:00Z' },
      ],
    }, () => new Date('2026-06-01T12:00:00Z'))
    expect(check('live')).toBe(true)
    expect(check('expired')).toBe(false)
    expect(check('absent')).toBe(false)
  })
})
