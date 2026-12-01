import { describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import type { JWK, KeyLike } from 'jose'
import {
  JoseJwtVerifier,
  mapClaims,
} from '@aifudogs/gateway-identity'

const issuer = 'https://idp.example.com'
const audience = 'https://gateway.example.com'

/** Generate an EdDSA key pair and a local JWKS over its public half. */
async function keyPair(): Promise<{ privateKey: KeyLike; publicKey: KeyLike; jwks: { keys: JWK[] } }> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
  const jwk = await exportJWK(publicKey)
  return { privateKey, publicKey, jwks: { keys: [{ ...jwk, kid: 'k1', alg: 'EdDSA' }] } }
}

describe('the federated bearer verifier', () => {
  it('verifies a token and maps its claims onto the chain', async () => {
    const { privateKey, jwks } = await keyPair()
    const token = await new SignJWT({ org: 'acme', department: 'eng', roles: 'developer auditor' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey)

    const verifier = new JoseJwtVerifier({
      issuer,
      audience,
      jwksUri: 'https://idp.example.com/.well-known/jwks.json',
      jwks: createLocalJWKSet(jwks),
      mapping: { orgId: 'org', departmentId: 'department', roles: 'roles' },
    })
    const claims = await verifier.verify(token)
    expect(claims?.principalId).toBe('user-1')
    expect(claims?.orgId).toBe('acme')
    expect(claims?.departmentId).toBe('eng')
    expect(claims?.roles).toEqual(['developer', 'auditor'])
  })

  it('refuses a token signed by another key', async () => {
    const { jwks } = await keyPair()
    const other = await keyPair()
    const token = await new SignJWT({ org: 'acme' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(other.privateKey)

    const verifier = new JoseJwtVerifier({
      issuer,
      audience,
      jwksUri: 'https://idp.example.com/.well-known/jwks.json',
      jwks: createLocalJWKSet(jwks),
      mapping: { orgId: 'org' },
    })
    expect(await verifier.verify(token)).toBeUndefined()
  })

  it('refuses an expired token', async () => {
    const { privateKey, jwks } = await keyPair()
    const token = await new SignJWT({ org: 'acme' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('user-1')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1800)
      .sign(privateKey)

    const verifier = new JoseJwtVerifier({
      issuer,
      audience,
      jwksUri: 'https://idp.example.com/.well-known/jwks.json',
      jwks: createLocalJWKSet(jwks),
      mapping: { orgId: 'org' },
    })
    expect(await verifier.verify(token)).toBeUndefined()
  })

  it('refuses a token for another audience', async () => {
    const { privateKey, jwks } = await keyPair()
    const token = await new SignJWT({ org: 'acme' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience('https://other.example.com')
      .setSubject('user-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey)

    const verifier = new JoseJwtVerifier({
      issuer,
      audience,
      jwksUri: 'https://idp.example.com/.well-known/jwks.json',
      jwks: createLocalJWKSet(jwks),
      mapping: { orgId: 'org' },
    })
    expect(await verifier.verify(token)).toBeUndefined()
  })

  it('maps nothing when the organization is missing', () => {
    expect(mapClaims({ sub: 'user-1' }, { orgId: 'org' })).toBeUndefined()
  })
})

describe('JWKS rotation', () => {
  interface JwksServer {
    readonly url: string
    publish(jwks: { keys: JWK[] }): void
    fetches(): number
    close(): Promise<void>
  }

  /** A JWKS endpoint whose contents can be swapped while the test runs. */
  async function jwksServer(): Promise<JwksServer> {
    let current: { keys: JWK[] } = { keys: [] }
    let fetches = 0
    const server = createServer((_request, response) => {
      fetches++
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(current))
    })
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()) })
    const address = server.address() as AddressInfo
    return {
      url: `http://127.0.0.1:${address.port}/jwks.json`,
      publish: (jwks) => { current = jwks },
      fetches: () => fetches,
      close: () => new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined || error === null ? resolve() : reject(error)))
      }),
    }
  }

  /** A key pair whose public half carries the given `kid`. */
  async function signingKey(kid: string): Promise<{ privateKey: KeyLike; jwks: { keys: JWK[] } }> {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
    const jwk = await exportJWK(publicKey)
    return { privateKey, jwks: { keys: [{ ...jwk, kid, alg: 'EdDSA' }] } }
  }

  /** A token for the given key. */
  async function tokenFor(privateKey: KeyLike, kid: string, lifetimeSec = 300): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    return await new SignJWT({ org: 'acme' })
      .setProtectedHeader({ alg: 'EdDSA', kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('user-1')
      .setIssuedAt(now)
      .setExpirationTime(now + lifetimeSec)
      .sign(privateKey)
  }

  /** A verifier over the test server. */
  function verifierFor(url: string): JoseJwtVerifier {
    return new JoseJwtVerifier({
      issuer,
      audience,
      jwksUri: url,
      // The production default is 30 s; zero is the same code path without
      // the wait, which is what makes rotation observable in a test.
      cooldownMs: 0,
      mapping: { orgId: 'org' },
    })
  }

  it('fetches once, caches, and refetches exactly once on an unknown kid', async () => {
    const first = await signingKey('k1')
    const second = await signingKey('k2')
    const server = await jwksServer()
    server.publish(first.jwks)
    const verifier = verifierFor(server.url)
    try {
      expect(await verifier.verify(await tokenFor(first.privateKey, 'k1'))).not.toBeUndefined()
      expect(server.fetches()).toBe(1)
      expect(await verifier.verify(await tokenFor(first.privateKey, 'k1'))).not.toBeUndefined()
      expect(server.fetches()).toBe(1)

      // The IdP rotates: a new kid, and the old key withdrawn.
      server.publish(second.jwks)
      expect(await verifier.verify(await tokenFor(second.privateKey, 'k2'))).not.toBeUndefined()
      expect(server.fetches()).toBe(2)
      expect(verifier.refreshCount).toBe(2)
    } finally {
      await server.close()
    }
  })

  it('refuses a token signed by a withdrawn key even after a refresh', async () => {
    const first = await signingKey('k1')
    const second = await signingKey('k2')
    const server = await jwksServer()
    server.publish(second.jwks)
    const verifier = verifierFor(server.url)
    try {
      expect(await verifier.verify(await tokenFor(first.privateKey, 'k1'))).toBeUndefined()
      expect(await verifier.verify(await tokenFor(second.privateKey, 'k2'))).not.toBeUndefined()
    } finally {
      await server.close()
    }
  })

  it('does not refetch for an expired token', async () => {
    const key = await signingKey('k1')
    const server = await jwksServer()
    server.publish(key.jwks)
    const verifier = verifierFor(server.url)
    try {
      expect(await verifier.verify(await tokenFor(key.privateKey, 'k1'))).not.toBeUndefined()
      const afterWarmUp = server.fetches()
      expect(await verifier.verify(await tokenFor(key.privateKey, 'k1', -60))).toBeUndefined()
      // The previous implementation retried *every* failure, which doubled
      // the cost of the most common one. This pins the fix.
      expect(server.fetches()).toBe(afterWarmUp)
      expect(verifier.refreshCount).toBe(afterWarmUp)
    } finally {
      await server.close()
    }
  })
})


describe('the live service-account family (JWKS)', () => {
  /** Sign an assertion the live verifier sees; `false` omits a claim. */
  async function signed(
    privateKey: KeyLike,
    payload: Record<string, unknown>,
    options: { jti?: boolean; exp?: boolean; iat?: boolean } = {},
  ): Promise<string> {
    const builder = new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject('svc-1')
    if (options.iat !== false) builder.setIssuedAt()
    if (options.exp !== false) builder.setExpirationTime('5m')
    if (options.jti !== false) builder.setJti('jti-1')
    return builder.sign(privateKey)
  }

  /** The verifier the composition root builds for the family. */
  function verifier(jwks: { keys: JWK[] }, overrides: Record<string, unknown> = {}): JoseJwtVerifier {
    return new JoseJwtVerifier({
      issuer,
      audience,
      jwks: createLocalJWKSet(jwks),
      mapping: { orgId: 'org', roles: 'scp', defaultPrincipalType: 'service_account' },
      requireJti: true,
      requireLifetime: true,
      requireScopes: true,
      ...overrides,
    })
  }

  it('accepts a signed assertion and maps org, scopes and the principal type', async () => {
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, { org: 'acme', scp: ['chat:complete'], principal_type: 'service_account' })
    await expect(verifier(jwks).verify(token)).resolves.toMatchObject({
      principalId: 'svc-1',
      principalType: 'service_account',
      orgId: 'acme',
      roles: ['chat:complete'],
    })
  })

  it('resolves a machine credential as a service account when the type claim is absent', async () => {
    // A standard service-account assertion says nothing about its type; the
    // family does, because it admits machines only.
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, { org: 'acme', scp: ['chat:complete'] })
    await expect(verifier(jwks).verify(token)).resolves.toMatchObject({ principalType: 'service_account' })
  })

  it('still resolves an OIDC token with no type claim as a human', async () => {
    // The two families point in opposite directions; changing one must not
    // change the other.
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, { org: 'acme' })
    await expect(verifier(jwks, {
      mapping: { orgId: 'org' },
      requireLifetime: false,
      requireScopes: false,
    }).verify(token)).resolves.toMatchObject({ principalType: 'user' })
  })

  it('refuses a revoked jti and fails closed when the denylist cannot answer', async () => {
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, { org: 'acme', scp: ['chat:complete'] })
    await expect(verifier(jwks, { isRevoked: (jti: string) => jti === 'jti-1' }).verify(token))
      .resolves.toBeUndefined()
    await expect(verifier(jwks, { isRevoked: () => { throw new Error('unreachable') } }).verify(token))
      .resolves.toBeUndefined()
  })

  // The rules the deleted offline verifier enforced (`service-account.ts`
  // before 33e141e): exp, iat, jti, scope presence, principal type. Each is a
  // deny in its own right, so the live family cannot be looser than the
  // component design says it is.
  it.each([
    {
      rule: 'no exp, so it would be a permanent credential',
      payload: { org: 'acme', scp: ['chat:complete'] },
      options: { exp: false },
    },
    {
      rule: 'no iat, so it cannot be dated',
      payload: { org: 'acme', scp: ['chat:complete'] },
      options: { iat: false },
    },
    {
      rule: 'no jti, so it cannot be revoked',
      payload: { org: 'acme', scp: ['chat:complete'] },
      options: { jti: false },
    },
    {
      rule: 'no scopes, so it authorizes nothing',
      payload: { org: 'acme' },
      options: {},
    },
    {
      rule: 'an empty scope list',
      payload: { org: 'acme', scp: [] },
      options: {},
    },
  ])('refuses an assertion with $rule', async ({ payload, options }) => {
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, payload, options)
    await expect(verifier(jwks).verify(token)).resolves.toBeUndefined()
  })

  it('refuses an assertion in a family whose scope claim is not configured', async () => {
    // `requireScopes` with no mapping is a configuration bug, and the safe
    // reading is a deny rather than an admission with an empty role list.
    const { privateKey, jwks } = await keyPair()
    const token = await signed(privateKey, { org: 'acme', scp: ['chat:complete'] })
    await expect(verifier(jwks, { mapping: { orgId: 'org' } }).verify(token)).resolves.toBeUndefined()
  })
})
