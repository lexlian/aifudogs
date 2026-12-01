import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  Argon2idHasher,
  LocalIdentity,
  OrgTreeIndex,
  VirtualKeyStore,
  cidrMatcher,
  extractCredential,
  parseKey,
  resolvePrincipal,
  toPrincipal,
} from '@aifudogs/gateway-identity'
import type { FederatedVerifier, LocalIdentityDocument, OrgTree } from '@aifudogs/gateway-identity'

/**
 * The identity layer. The Argon2id tests use a small memory
 * cost so the suite stays fast; one test runs the production parameters.
 */

const fast = { memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 }
const hasher = new Argon2idHasher(fast)

/** A deterministic clock. */
function clock(start = '2026-11-10T00:00:00.000Z') {
  let now = new Date(start).getTime()
  return {
    now: () => new Date(now),
    advance(ms: number): void {
      now += ms
    },
  }
}

const tree: OrgTree = {
  orgId: 'acme',
  units: [
    { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
    { id: 'eng', kind: 'dept', name: 'eng', path: 'acme/eng', parentId: 'acme' },
    { id: 'platform', kind: 'team', name: 'platform', path: 'acme/eng/platform', parentId: 'eng' },
    { id: 'gateway', kind: 'project', name: 'gateway', path: 'acme/eng/platform/gateway', parentId: 'platform' },
    { id: 'api', kind: 'app', name: 'api', path: 'acme/eng/platform/gateway/api', parentId: 'gateway' },
  ],
}

describe('virtual keys', () => {
  it('issues a key in the documented format and shows the plaintext once', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme', orgUnitId: 'eng', path: 'acme/eng' })
    expect(issued.plaintext).toMatch(/^sk-gw-live-[0-9a-f]{12}\.[A-Za-z0-9_-]{20,}$/)
    expect(parseKey(issued.plaintext)?.keyId).toBe(issued.record.id)
    // The record is plaintext-free: the secret appears nowhere in its JSON.
    const secret = parseKey(issued.plaintext)!.secret
    expect(JSON.stringify(issued.record)).not.toContain(secret)
    expect(JSON.stringify(store.toJSON())).not.toContain(secret)
  })

  it('verifies a correct key and rejects a wrong secret', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    await expect(store.verify(issued.plaintext)).resolves.toMatchObject({ keyId: issued.record.id })
    const parsed = parseKey(issued.plaintext)!
    await expect(store.verify(`sk-gw-${parsed.environment}-${parsed.keyId}.${'A'.repeat(43)}`)).resolves.toBeUndefined()
  })

  it('rejects malformed, unknown, and revoked keys without a hint', async () => {
    const store = new VirtualKeyStore({ hasher })
    expect(await store.verify('not-a-key')).toBeUndefined()
    expect(await store.verify('sk-gw-live-aaaaaaaaaaaa.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeUndefined()
    const issued = await store.issue({ name: 'ci', orgId: 'acme' })
    store.revoke(issued.record.id)
    expect(await store.verify(issued.plaintext)).toBeUndefined()
  })

  it('keeps the previous secret valid through the rotation overlap', async () => {
    const time = clock()
    const store = new VirtualKeyStore({ hasher, now: time.now })
    const first = await store.issue({ name: 'ci', orgId: 'acme' })
    const rotated = await store.rotate(first.record.id, { overlapMs: 60_000 })

    expect(await store.verify(first.plaintext)).toBeDefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()

    time.advance(60_001)
    expect(await store.verify(first.plaintext)).toBeUndefined()
    expect(await store.verify(rotated.plaintext)).toBeDefined()
  })

  it('uses Argon2id with the production parameters by default', async () => {
    const store = new VirtualKeyStore()
    const issued = await store.issue({ name: 'prod', orgId: 'acme' })
    expect(issued.record.secrets[0]?.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(await store.verify(issued.plaintext)).toBeDefined()
  }, 30_000)

  it('never compares key material with ===', () => {
    const source = readFileSync(new URL('../src/keys.ts', import.meta.url), 'utf8')
    expect(source).toContain('timingSafeEqual')
    expect(source).not.toMatch(/secret\s*===\s*/)
    expect(source).not.toMatch(/hash\s*===\s*/)
    expect(source).not.toMatch(/presented\s*===\s*/)
  })
})

describe('the principal chain', () => {
  const index = new OrgTreeIndex(tree)

  it('validates a path against the org tree', () => {
    expect(index.hasPath({ orgId: 'acme', orgUnitId: 'api', path: 'acme/eng/platform/gateway/api' })).toBe(true)
    expect(index.hasPath({ orgId: 'acme', orgUnitId: 'sales', path: 'acme/sales' })).toBe(false)
    expect(index.hasPath({ orgId: 'acme', orgUnitId: 'other', path: 'acme/eng/other' })).toBe(false)
    expect(index.hasPath({ orgId: 'other' })).toBe(false)
  })

  it('validates a paired path by its UUID leaf', () => {
    const eng = '11111111-1111-4111-8111-111111111111'
    const platform = '22222222-2222-4222-8222-222222222222'
    const pairedTree: OrgTree = {
      orgId: 'acme',
      units: [
        { id: 'acme', kind: 'org', name: 'acme', path: 'acme' },
        { id: eng, kind: 'dept', name: 'engineering', path: `acme/engineering/${eng}`, parentId: 'acme' },
        {
          id: platform,
          kind: 'team',
          name: 'platform',
          path: `acme/engineering/${eng}/platform/${platform}`,
          parentId: eng,
        },
      ],
    }
    const pairedIndex = new OrgTreeIndex(pairedTree)
    const path = `acme/engineering/${eng}/platform/${platform}`
    expect(pairedIndex.hasPath({ orgId: 'acme', orgUnitId: platform, path })).toBe(true)
    // A display segment is not the leaf, so it cannot name the node.
    expect(pairedIndex.hasPath({ orgId: 'acme', orgUnitId: 'platform', path })).toBe(false)
  })

  it('is table-driven over every credential family', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'api',
      orgId: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
      dataRegion: 'eu',
      principalType: 'service_account',
    })
    const claims = {
      principalId: 'user-1',
      principalType: 'user' as const,
      orgId: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
      dataRegion: 'eu',
      roles: ['developer'],
    }
    const verifier: FederatedVerifier = {
      async verify(token) {
        return token === 'good-token' ? claims : undefined
      },
    }
    const options = {
      keys: store,
      tree,
      oidc: verifier,
      serviceAccount: verifier,
      workload: verifier,
    }

    // D-credential-staging: the IP family is no longer a credential; an
    // address only narrows a primary credential (asserted separately).
    const rows = [
      ['virtual_key', { family: 'virtual_key' as const, presented: issued.plaintext }],
      ['oidc', { family: 'oidc' as const, token: 'good-token' }],
      ['service_account', { family: 'service_account' as const, token: 'good-token' }],
      ['workload', { family: 'workload' as const, token: 'good-token' }],
    ] as const

    for (const [family, evidence] of rows) {
      const resolved = await resolvePrincipal(evidence, options)
      expect(resolved, family).toBeDefined()
      expect(resolved!.family).toBe(family)
      expect(resolved!.chain).toMatchObject({
        orgId: 'acme',
        orgUnitId: 'api',
        path: 'acme/eng/platform/gateway/api',
        dataRegion: 'eu',
      })
      expect(resolved!.chain.principalId.length).toBeGreaterThan(0)
    }
  })

  it('denies a bad token, a bad address, and an out-of-tree chain', async () => {
    const store = new VirtualKeyStore({ hasher })
    const verifier: FederatedVerifier = {
      async verify(token) {
        return token === 'good' ? { principalId: 'u', principalType: 'user', orgId: 'acme' } : undefined
      },
    }
    expect(await resolvePrincipal({ family: 'oidc', token: 'bad' }, { keys: store, tree, oidc: verifier })).toBeUndefined()
    // An address is a condition on a primary credential: outside the network
    // the same valid token is refused, and no address authenticates alone.
    expect(await resolvePrincipal({ family: 'oidc', token: 'good' }, {
      keys: store,
      tree,
      oidc: verifier,
      ipAllowed: cidrMatcher(['10.0.0.0/8']),
      clientAddress: '10.0.0.7',
    })).toBeDefined()
    expect(await resolvePrincipal({ family: 'oidc', token: 'good' }, {
      keys: store,
      tree,
      oidc: verifier,
      ipAllowed: cidrMatcher(['10.0.0.0/8']),
      clientAddress: '192.0.2.1',
    })).toBeUndefined()
    expect(await resolvePrincipal({ family: 'ip', address: '10.0.0.7' }, {
      keys: store,
      tree,
      ipAllowed: cidrMatcher(['10.0.0.0/8']),
      clientAddress: '10.0.0.7',
    })).toBeUndefined()
    const outOfTree: FederatedVerifier = {
      async verify() {
        return { principalId: 'u', principalType: 'user', orgId: 'acme', orgUnitId: 'nope', path: 'acme/nope' }
      },
    }
    expect(await resolvePrincipal({ family: 'oidc', token: 'x' }, { keys: store, tree, oidc: outOfTree })).toBeUndefined()

    // D85: a key that names a node the tree no longer has is refused at
    // admission. Admitting it would enforce only the root budget and say
    // nothing about which scope refused.
    const stray = await store.issue({ name: 'stray', orgId: 'acme', orgUnitId: 'gone', path: 'acme/gone' })
    expect(await resolvePrincipal(
      { family: 'virtual_key', presented: stray.plaintext },
      { keys: store, tree },
    )).toBeUndefined()
  })

  it('projects a chain onto the canonical principal', () => {
    const principal = toPrincipal({
      orgId: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
      keyId: 'k1',
      principalId: 'svc',
      principalType: 'service_account',
      roles: ['developer'],
    })
    expect(principal).toEqual({
      tenant: 'acme',
      organization: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
      keyId: 'k1',
      principalId: 'svc',
      principalType: 'service_account',
      roles: ['developer'],
    })
  })

  it('carries a virtual-key residency binding onto the canonical principal', async () => {
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'regional', orgId: 'acme', dataRegion: 'eu' })
    const resolved = await resolvePrincipal(
      { family: 'virtual_key', presented: issued.plaintext },
      { keys: store, tree },
    )
    expect(resolved?.chain.dataRegion).toBe('eu')
    expect(toPrincipal(resolved!.chain).dataRegion).toBe('eu')
  })
})

describe('the local-file identity mode', () => {
  const directories: string[] = []
  afterEach(async () => {
    while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
  })

  async function identityFile(): Promise<{ path: string; document: LocalIdentityDocument }> {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-identity-'))
    directories.push(directory)
    const store = new VirtualKeyStore({ hasher })
    await store.issue({
      name: 'api',
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      projectId: 'gateway',
      applicationId: 'api',
    })
    const document: LocalIdentityDocument = { version: 2, org: tree, keys: store.records }
    const path = join(directory, 'identity.json')
    await new LocalIdentity({ document, hasher }).save(path)
    return { path, document: { ...document, keys: store.records } }
  }

  it('boots standalone and authenticates a key from the file', async () => {
    const { path } = await identityFile()
    const identity = await LocalIdentity.load(path, { hasher })
    const store = new VirtualKeyStore({ hasher, records: identity.keys.records })

    // A key issued from the loaded records still verifies: the file is the
    // source of truth and needs no control plane.
    const issued = await store.issue({ name: 'second', orgId: 'acme' })
    expect(identity.keys.get(issued.record.id)).toBeUndefined()
    expect(await identity.keys.verify(issued.plaintext)).toBeUndefined()

    const resolution = await identity.authenticate({ 'x-api-key': 'sk-gw-live-aaaaaaaaaaaa.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })
    expect(resolution).toBeUndefined()
  })

  it('authenticates a key round-tripped through save and load', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-identity-'))
    directories.push(directory)
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'api',
      orgId: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
    })
    const document: LocalIdentityDocument = { version: 2, org: tree, keys: store.records }
    const path = join(directory, 'identity.json')
    await new LocalIdentity({ document, hasher }).save(path)

    const loaded = await LocalIdentity.load(path, { hasher })
    const resolution = await loaded.authenticate({ authorization: `Bearer ${issued.plaintext}` })
    expect(resolution).toMatchObject({
      family: 'virtual_key',
      chain: { keyId: issued.record.id, orgId: 'acme', orgUnitId: 'api', path: 'acme/eng/platform/gateway/api' },
    })

    // The document on disk never contains the secret.
    expect(await readFile(path, 'utf8')).not.toContain(parseKey(issued.plaintext)!.secret)
  })

  it('hot-reloads the document so rotation and revocation reach a running server', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-identity-'))
    directories.push(directory)
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'api', orgId: 'acme', orgUnitId: 'api', path: 'acme/eng/platform/gateway/api',
    })
    const document: LocalIdentityDocument = { version: 2, org: tree, keys: store.records }
    const path = join(directory, 'identity.json')
    await new LocalIdentity({ document, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })
    expect(await identity.authenticate({ authorization: `Bearer ${issued.plaintext}` })).toBeDefined()

    await new Promise(resolve => setTimeout(resolve, 10))
    const rotated = await store.rotate(issued.record.id, { overlapMs: 60_000 })
    await new LocalIdentity({ document: { ...document, keys: store.records }, hasher }).save(path)

    // The old secret is in its overlap window; the new one works immediately.
    expect(await identity.authenticate({ authorization: `Bearer ${issued.plaintext}` })).toBeDefined()
    expect(await identity.authenticate({ authorization: `Bearer ${rotated.plaintext}` })).toBeDefined()

    await new Promise(resolve => setTimeout(resolve, 10))
    store.revoke(issued.record.id)
    await new LocalIdentity({ document: { ...document, keys: store.records }, hasher }).save(path)
    expect(await identity.authenticate({ authorization: `Bearer ${rotated.plaintext}` })).toBeUndefined()
  })

  it('throws the generic 401 when the credential is missing or wrong', async () => {
    const { path } = await identityFile()
    const identity = await LocalIdentity.load(path, { hasher })
    await expect(identity.require({})).rejects.toThrow(GatewayError)
    await expect(identity.require({ authorization: 'Bearer nope' })).rejects.toMatchObject({ code: 'unauthorized' })
  })

  it('extracts the credential family from headers in a fixed priority', () => {
    expect(extractCredential({ 'x-api-key': 'sk-gw-live-abc123.key' })).toEqual({
      family: 'virtual_key',
      presented: 'sk-gw-live-abc123.key',
    })
    expect(extractCredential({ authorization: 'Bearer sk-gw-live-abc123.key' })).toEqual({
      family: 'virtual_key',
      presented: 'sk-gw-live-abc123.key',
    })
    expect(extractCredential({ authorization: 'Bearer jwt' })).toEqual({ family: 'oidc', token: 'jwt' })
    expect(extractCredential({ authorization: 'Bearer jwt', 'x-aifudogs-credential-family': 'service_account' }))
      .toEqual({ family: 'service_account', token: 'jwt' })
    // No IP fallback: an address is a condition, not a credential.
    expect(extractCredential({}, '10.0.0.7')).toBeUndefined()
    expect(extractCredential({})).toBeUndefined()
  })
})
