// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWK, KeyLike } from 'jose'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'

/**
 * Federated identity through the real composition root.
 *
 * `aifudogs serve` is what an operator runs, so the proof that a federated
 * bearer authenticates has to go through it: config file → `JoseJwtVerifier`
 * → `LocalIdentity` → the HTTP server's `authenticate` seam. The unit tests
 * prove the verifier; this proves the wiring.
 */

const issuer = 'https://idp.example.com'
const audience = 'https://gateway.example.com'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A mutable JWKS endpoint. */
async function jwksServer(jwks: { keys: JWK[] }): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(jwks))
  })
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address() as AddressInfo
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  return `http://127.0.0.1:${address.port}/jwks.json`
}

/** A temporary directory that the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-federated-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** Settled ledger rows, tolerating a not-yet-created file. */
async function ledgerRows(directory: string): Promise<number> {
  const text = await readFile(join(directory, 'usage.jsonl'), 'utf8').catch(() => '')
  return text.trim() === '' ? 0 : text.trim().split('\n').length
}

/** A refused credential must never be written to an on-disk log. */
async function logsContain(directory: string, secret: string): Promise<boolean> {
  for (const name of ['audit.jsonl', 'usage.jsonl']) {
    const text = await readFile(join(directory, name), 'utf8').catch(() => '')
    if (text.includes(secret)) return true
  }
  return false
}

/** A token the configured IdP would issue. */
async function tokenFor(
  privateKey: KeyLike,
  kid: string,
  claims: Record<string, unknown>,
  options: { subject?: string; exp?: boolean; iat?: boolean; jti?: boolean } = {},
): Promise<string> {
  const builder = new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(options.subject ?? 'user-1')
  if (options.iat !== false) builder.setIssuedAt()
  if (options.exp !== false) builder.setExpirationTime('5m')
  if (options.jti === true) builder.setJti('jti-1')
  return await builder.sign(privateKey)
}

describe('federated identity through aifudogs serve', () => {
  it('authenticates an IdP bearer and refuses everything else', async () => {
    const key = await generateKeyPair('EdDSA', { extractable: true })
    const jwk = await exportJWK(key.publicKey)
    const jwksUri = await jwksServer({ keys: [{ ...jwk, kid: 'k1', alg: 'EdDSA' }] })

    const other = await generateKeyPair('EdDSA', { extractable: true })
    const directory = await workspace()
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({
      version: 1,
      org: { orgId: 'acme' },
      keys: [],
    }))

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      identityFile,
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
      federated: {
        oidc: {
          issuer,
          audience,
          jwksUri,
          mapping: { orgId: 'org' },
        },
      },
    }

    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => gateway.dispose())
    const rowsBefore = await ledgerRows(directory)
    const get = async (headers: Record<string, string>): Promise<Response> =>
      await fetch(`${gateway.base}/v1/models`, { headers })

    // No credential at all: the data plane requires one. Every refusal below
    // is a discovery call, so none of them may dispatch or settle a ledger row.
    const bare = await get({})
    expect(bare.status).toBe(401)
    expect(await bare.json()).toMatchObject({ error: { code: 'unauthorized' } })
    expect(await ledgerRows(directory)).toBe(rowsBefore)

    // A token from the configured IdP resolves a principal. Since model groups
    // v2 the credential's model entitlement — not its roles — is the data-plane
    // authority, and an IdP assertion carries no entitlement fields yet, so the
    // authenticated caller is refused `403` rather than served. The distinction
    // from the 401s below is the property: the credential was recognised, and
    // the refusal names the missing grant (fail-closed).
    const token = await tokenFor(key.privateKey, 'k1', { org: 'acme' })
    const allowed = await get({ authorization: `Bearer ${token}` })
    expect(allowed.status).toBe(403)
    await expect(allowed.json()).resolves.toMatchObject({ error: { code: 'forbidden' } })

    // A token signed by another key is not a credential. The assertion is more
    // than a status: the bearer is not echoed in the body or written to a log,
    // and nothing was dispatched or billed.
    const forged = await tokenFor(other.privateKey, 'k1', { org: 'acme' })
    const forgedResponse = await get({ authorization: `Bearer ${forged}` })
    expect(forgedResponse.status).toBe(401)
    expect(await forgedResponse.json()).toMatchObject({ error: { code: 'unauthorized' } })
    expect(await logsContain(directory, forged)).toBe(false)
    expect(await ledgerRows(directory)).toBe(rowsBefore)

    // A token with no organization cannot form a chain, so it denies.
    const anonymous = await tokenFor(key.privateKey, 'k1', {})
    const anonymousResponse = await get({ authorization: `Bearer ${anonymous}` })
    expect(anonymousResponse.status).toBe(401)
    expect(await anonymousResponse.json()).toMatchObject({ error: { code: 'unauthorized' } })
    expect(await logsContain(directory, anonymous)).toBe(false)
    expect(await ledgerRows(directory)).toBe(rowsBefore)
  })
})

describe('the service-account family through aifudogs serve.', () => {
  it('accepts a scoped, expiring assertion and refuses one that never expires', async () => {
    const key = await generateKeyPair('EdDSA', { extractable: true })
    const jwk = await exportJWK(key.publicKey)
    const jwksUri = await jwksServer({ keys: [{ ...jwk, kid: 'k1', alg: 'EdDSA' }] })

    const directory = await workspace()
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'acme' }, keys: [] }))

    const gateway = await startGateway({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        identityFile,
        models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
        federated: {
          serviceAccount: { issuer, audience, jwksUri },
        },
      },
      configPath: join(directory, 'gateway.config.json'),
    })
    cleanup.push(() => gateway.dispose())
    const get = async (headers: Record<string, string>): Promise<Response> =>
      await fetch(`${gateway.base}/v1/models`, { headers })
    const asServiceAccount = (token: string): Record<string, string> => ({
      authorization: `Bearer ${token}`,
      'x-aifudogs-credential-family': 'service_account',
    })

    // A standard machine assertion: no principal_type claim, a scope list,
    // an id, and a bounded lifetime.
    const assertion = await tokenFor(key.privateKey, 'k1', { org: 'acme', scp: ['chat:complete'] }, {
      subject: 'svc-1',
      jti: true,
    })
    // Authenticated, but the service account holds no model entitlement: its
    // `scp` list maps to console roles, and roles no longer grant chat (v2
    // §3.4), so discovery is refused `403` — not `401`, which is what proves the
    // assertion was verified.
    const scoped = await get(asServiceAccount(assertion))
    expect(scoped.status).toBe(403)
    await expect(scoped.json()).resolves.toMatchObject({ error: { code: 'forbidden' } })

    // The bug: `jose` validates `exp` only when the claim is present, so the
    // composition root must require it. An assertion with no expiry is a
    // permanent credential and is refused, exactly like an expired one.
    const permanent = await tokenFor(key.privateKey, 'k1', { org: 'acme', scp: ['chat:complete'] }, {
      subject: 'svc-1',
      jti: true,
      exp: false,
    })
    expect((await get(asServiceAccount(permanent))).status).toBe(401)

    // The scope list is the assertion's authority; without it, nothing is
    // authorized.
    const unscoped = await tokenFor(key.privateKey, 'k1', { org: 'acme' }, { subject: 'svc-1', jti: true })
    expect((await get(asServiceAccount(unscoped))).status).toBe(401)
  }, 20_000)
})
