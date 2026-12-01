// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Argon2idHasher,
  LocalIdentity,
  VirtualKeyStore,
  extractCredential,
} from '@aifudogs/gateway-identity'
import type {
  FederatedClaims,
  FederatedVerifier,
  LocalIdentityDocument,
  OrgTree,
  ScimSnapshot,
} from '@aifudogs/gateway-identity'

/**
 * The local identity document's failure modes and its reload path: a document
 * that is not JSON, not an object, the wrong version, or has no org tree is
 * refused at load; a running instance keeps its last-known-good set when the
 * file disappears or is half-written; and a bundle install swaps keys and
 * tree in one generation.
 */

const hasher = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })

const tree: OrgTree = {
  orgId: 'acme',
  units: [
    { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
    { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
  ],
}

/** The temporary directories the suite owns. */
const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** Write a file under a fresh temporary directory. */
async function tempFile(name: string, content: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-identity-doc-'))
  directories.push(directory)
  const path = join(directory, name)
  await writeFile(path, content)
  return path
}

/** A key issued against the fixture hasher. */
async function issuedKey() {
  const store = new VirtualKeyStore({ hasher })
  const issued = await store.issue({ name: 'api', orgId: 'acme', orgUnitId: 'eng', path: 'acme/eng' })
  return { store, issued }
}

/** Push the file's mtime forward so a reload cannot be skipped as unchanged. */
async function touchForward(path: string): Promise<void> {
  const future = new Date(Date.now() + 60_000)
  await utimes(path, future, future)
}

describe('loading the local identity document', () => {
  it('refuses a file that is not JSON', async () => {
    const path = await tempFile('identity.json', 'not json')
    await expect(LocalIdentity.load(path)).rejects.toThrow(/not valid JSON/)
  })

  it('refuses a file that is not an object', async () => {
    const nul = await tempFile('null.json', 'null')
    const scalar = await tempFile('scalar.json', '"identity"')
    await expect(LocalIdentity.load(nul)).rejects.toThrow(/not an object/)
    await expect(LocalIdentity.load(scalar)).rejects.toThrow(/not an object/)
  })

  it('refuses an unsupported document version', async () => {
    const path = await tempFile('v3.json', JSON.stringify({ version: 3, org: tree, keys: [] }))
    await expect(LocalIdentity.load(path)).rejects.toThrow(/unsupported version/)
  })

  it('refuses a document with no org tree', async () => {
    const missing = await tempFile('missing-org.json', JSON.stringify({ version: 2, keys: [] }))
    const malformed = await tempFile('bad-org.json', JSON.stringify({ version: 2, org: {}, keys: [] }))
    await expect(LocalIdentity.load(missing)).rejects.toThrow(/has no org tree/)
    await expect(LocalIdentity.load(malformed)).rejects.toThrow(/has no org tree/)
  })

  it('carries an address condition through save and load', async () => {
    const { store, issued } = await issuedKey()
    const document: LocalIdentityDocument = {
      version: 2,
      org: tree,
      keys: store.records,
      ip: { allow: ['10.0.0.0/8'] },
    }
    const path = await tempFile('identity.json', '{}')
    await new LocalIdentity({ document, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })

    expect(identity.toDocument().ip).toEqual({ allow: ['10.0.0.0/8'] })
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext }, '192.0.2.1')).toBeUndefined()
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext }, '10.1.2.3'))
      .toMatchObject({ family: 'virtual_key', chain: { keyId: issued.record.id } })
  })

  it('returns the resolution a valid key proves', async () => {
    const { store, issued } = await issuedKey()
    const path = await tempFile('identity.json', '{}')
    await new LocalIdentity({ document: { version: 2, org: tree, keys: store.records }, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })

    const resolution = await identity.require({ authorization: `Bearer ${issued.plaintext}` })
    expect(resolution.family).toBe('virtual_key')
    expect(resolution.chain).toMatchObject({ keyId: issued.record.id, orgId: 'acme', orgUnitId: 'eng', path: 'acme/eng' })
  })
})

describe('workload admission (D-credential-staging)', () => {
  it('refuses a workload certificate when no verifier is configured', async () => {
    const identity = new LocalIdentity({ document: { version: 2, org: tree, keys: [] }, hasher })
    expect(await identity.authenticateWorkload('spiffe://acme.internal/ns/payments/sa/worker'))
      .toBeUndefined()
  })

  it('resolves a verified workload through the installed directory', async () => {
    const workload: FederatedVerifier = {
      async verify(token) {
        return token === 'spiffe://acme.internal/ns/payments/sa/worker'
          ? { principalId: 'worker-payments', principalType: 'service_account', orgId: 'acme', orgUnitId: 'eng', path: 'acme/eng' }
          : undefined
      },
    }
    const identity = new LocalIdentity({ document: { version: 2, org: tree, keys: [] }, hasher, workload })
    identity.installSnapshot([], tree, 'gen-1', { users: [], groups: [] })

    const resolution = await identity.authenticateWorkload('spiffe://acme.internal/ns/payments/sa/worker')
    expect(resolution).toMatchObject({
      family: 'workload',
      chain: { principalId: 'worker-payments', orgUnitId: 'eng', path: 'acme/eng' },
    })
    expect(await identity.authenticateWorkload('spiffe://acme.internal/ns/other/sa/x')).toBeUndefined()
  })

  it('clears the provisioned directory when a bundle carries none', async () => {
    const claims: FederatedClaims = {
      principalId: 'user-1',
      principalType: 'user',
      orgId: 'acme',
      departmentId: 'eng',
    }
    const oidc: FederatedVerifier = { async verify() { return claims } }
    const inactive: ScimSnapshot = {
      users: [{
        id: 'u1',
        userName: 'user-1',
        active: false,
        org: 'acme',
        emails: [],
        groups: [],
        meta: { resourceType: 'User', created: '2026-01-01T00:00:00Z', lastModified: '2026-01-01T00:00:00Z' },
      }],
      groups: [],
    }
    const identity = new LocalIdentity({ document: { version: 2, org: tree, keys: [] }, hasher, oidc })
    identity.installSnapshot([], tree, 'gen-1', inactive)
    expect(await identity.authenticate({ authorization: 'Bearer token' })).toBeUndefined()

    identity.installSnapshot([], tree, 'gen-2')
    expect(await identity.authenticate({ authorization: 'Bearer token' })).toBeDefined()
  })
})

describe('reloading the identity document', () => {
  it('keeps the last-known-good set when the file disappears', async () => {
    const { store, issued } = await issuedKey()
    const path = await tempFile('identity.json', '{}')
    await new LocalIdentity({ document: { version: 2, org: tree, keys: store.records }, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext })).toBeDefined()

    await rm(path)
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext })).toBeDefined()
  })

  it('keeps the last-known-good set when the file is half-written', async () => {
    const { store, issued } = await issuedKey()
    const path = await tempFile('identity.json', '{}')
    await new LocalIdentity({ document: { version: 2, org: tree, keys: store.records }, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })

    await writeFile(path, '{"version":1,')
    await touchForward(path)
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext })).toBeDefined()
  })

  it('ignores a reloaded document with an unsupported version', async () => {
    const { store, issued } = await issuedKey()
    const path = await tempFile('identity.json', '{}')
    await new LocalIdentity({ document: { version: 2, org: tree, keys: store.records }, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })

    await writeFile(path, JSON.stringify({ version: 3, org: tree, keys: [] }))
    await touchForward(path)
    // An unreadable document is ignored rather than half-applied, so the
    // generation already installed keeps serving.
    expect(await identity.authenticate({ 'x-api-key': issued.plaintext })).toBeDefined()
  })
})

describe('replacing the key set from a bundle (D40)', () => {
  it('swaps the keys and the tree and advances the generation', async () => {
    const { issued } = await issuedKey()
    const identity = new LocalIdentity({ document: { version: 2, org: tree, keys: [] }, hasher })
    expect(identity.generation).toBe('local:0')

    identity.replaceKeys([issued.record], { orgId: 'acme', units: [{ id: 'acme', kind: 'org', name: 'acme', path: 'acme' }] })
    expect(identity.generation).toBe('local:1')
    expect(identity.keys.records.map(record => record.id)).toEqual([issued.record.id])
    expect(identity.toDocument().org).toEqual({ orgId: 'acme', units: [{ id: 'acme', kind: 'org', name: 'acme', path: 'acme' }] })

    identity.replaceKeys([])
    expect(identity.generation).toBe('local:2')
    expect(identity.keys.records).toEqual([])
    // Omitting the tree keeps the installed one.
    expect(identity.toDocument().org).toEqual({ orgId: 'acme', units: [{ id: 'acme', kind: 'org', name: 'acme', path: 'acme' }] })
  })
})

describe('credential extraction from repeated headers', () => {
  it('reads the first value of an array header', () => {
    expect(extractCredential({ 'x-api-key': ['sk-gw-live-abc.key'] }))
      .toEqual({ family: 'virtual_key', presented: 'sk-gw-live-abc.key' })
    expect(extractCredential({ authorization: ['Bearer jwt'] })).toEqual({ family: 'oidc', token: 'jwt' })
    expect(extractCredential({
      authorization: 'Bearer jwt',
      'x-aifudogs-credential-family': ['service_account'],
    })).toEqual({ family: 'service_account', token: 'jwt' })
  })

  it('ignores an empty bearer token', () => {
    expect(extractCredential({ authorization: 'Bearer ' })).toBeUndefined()
  })
})
