// SPDX-License-Identifier: Apache-2.0
/**
 * T-ID-05 — the federated verifier against hostile tokens.
 *
 * A federated token is a data-plane credential. The verifier's contract is
 * narrow: it returns claims for a token it verified, and `undefined` for every
 * other case. In particular there is no path that resolves an unsigned token,
 * a token signed with the wrong algorithm, or a token whose claims are
 * incomplete.
 *
 * The suite uses a locally generated RSA key pair and a local JWKS set, so no
 * network is involved and every case is deterministic.
 */

import { describe, expect, it } from 'vitest'
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import { JoseJwtVerifier, mapClaims } from '@aifudogs/gateway-identity'

const issuer = 'https://idp.example.test/'
const audience = 'aifudogs'
const mapping = {
  orgId: 'org_id',
  departmentId: 'dept_id',
  teamId: 'team_id',
  roles: 'roles',
}

/** Build one verifier over a fresh key pair and local JWKS. */
async function harness(options: {
  isRevoked?: (jti: string) => boolean
  requireJti?: boolean
} = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = await exportJWK(publicKey)
  const jwks = createLocalJWKSet({ keys: [{ ...jwk, kid: 'key-1', alg: 'RS256', use: 'sig' }] })
  const verifier = new JoseJwtVerifier({
    issuer,
    audience,
    jwksUri: 'https://idp.example.test/jwks',
    mapping,
    jwks,
    ...(options.isRevoked !== undefined ? { isRevoked: options.isRevoked } : {}),
    ...(options.requireJti !== undefined ? { requireJti: options.requireJti } : {}),
  })

  /** Sign a token with the suite's private key. */
  async function sign(
    payload: Record<string, unknown>,
    header: Record<string, unknown> = { alg: 'RS256', kid: 'key-1' },
    expires = '5m',
  ): Promise<string> {
    return new SignJWT(payload)
      .setProtectedHeader(header as { alg: string })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime(expires)
      .sign(privateKey)
  }

  return { verifier, sign, jwk, privateKey, publicKey }
}

describe('the federated verifier against hostile tokens', () => {
  it('accepts a valid RS256 token and maps the principal chain', async () => {
    const { verifier, sign } = await harness()
    const token = await sign({
      sub: 'user-1',
      principal_type: 'user',
      org_id: 'acme',
      dept_id: 'eng',
      team_id: 'platform',
      roles: 'admin,auditor',
    })
    // The verifier also attaches the claim values an entitlement rule can
    // match, including the registered claims the IdP sent.
    expect(await verifier.verify(token)).toMatchObject({
      principalId: 'user-1',
      principalType: 'user',
      orgId: 'acme',
      departmentId: 'eng',
      teamId: 'platform',
      roles: ['admin', 'auditor'],
      attributes: { org_id: 'acme', roles: 'admin,auditor' },
    })
  })

  it('denies a token with no organization claim', async () => {
    const { verifier, sign } = await harness()
    expect(await verifier.verify(await sign({ sub: 'user-1' }))).toBeUndefined()
  })

  it('denies an expired token, even when it is correctly signed', async () => {
    const { verifier, privateKey } = await harness()
    const token = await new SignJWT({ sub: 'user-1', org_id: 'acme' })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3_600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1_800)
      .sign(privateKey)
    expect(await verifier.verify(token)).toBeUndefined()
  })

  it('denies the wrong audience and the wrong issuer', async () => {
    const { verifier, privateKey } = await harness()
    const otherAudience = await new SignJWT({ sub: 'u', org_id: 'acme' })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setIssuer(issuer)
      .setAudience('some-other-service')
      .setExpirationTime('5m')
      .sign(privateKey)
    expect(await verifier.verify(otherAudience)).toBeUndefined()

    const otherIssuer = await new SignJWT({ sub: 'u', org_id: 'acme' })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setIssuer('https://evil.example.test/')
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(privateKey)
    expect(await verifier.verify(otherIssuer)).toBeUndefined()
  })

  it('denies an unsigned token (alg: none)', async () => {
    const { verifier } = await harness()
    const encode = (value: unknown): string =>
      Buffer.from(JSON.stringify(value)).toString('base64url')
    const unsigned = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
      sub: 'attacker',
      org_id: 'acme',
      iss: issuer,
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 600,
    })}.`
    expect(await verifier.verify(unsigned)).toBeUndefined()
  })

  it('denies an HS256 token signed with the public key material', async () => {
    const { verifier, jwk } = await harness()
    // The classic algorithm-confusion shape: tell the verifier the RSA public
    // key is an HMAC secret. A verifier that picks the algorithm from the
    // token header accepts this; one that pins it does not.
    const secret = new TextEncoder().encode(jwk.n ?? '')
    const token = await new SignJWT({ sub: 'attacker', org_id: 'acme' })
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(secret)
    expect(await verifier.verify(token)).toBeUndefined()
  })

  it('denies a revoked assertion id', async () => {
    const { verifier, sign } = await harness({ isRevoked: jti => jti === 'revoked-1' })
    const token = await sign({ sub: 'svc', org_id: 'acme', jti: 'revoked-1' })
    expect(await verifier.verify(token)).toBeUndefined()

    const live = await sign({ sub: 'svc', org_id: 'acme', jti: 'live-1' })
    expect(await verifier.verify(live)).toMatchObject({ orgId: 'acme' })
  })

  it('requires a jti when the service-account family is configured to', async () => {
    const { verifier, sign } = await harness({ requireJti: true })
    expect(await verifier.verify(await sign({ sub: 'u', org_id: 'acme' }))).toBeUndefined()
    expect(await verifier.verify(await sign({ sub: 'u', org_id: 'acme', jti: 'j-1' })))
      .toMatchObject({ orgId: 'acme' })
  })

  it('maps an empty or absent roles claim to no roles, never to a wildcard', () => {
    expect(mapClaims({ sub: 'u', org_id: 'acme' }, mapping)).toEqual({
      principalId: 'u',
      principalType: 'user',
      orgId: 'acme',
    })
    expect(mapClaims({ sub: 'u', org_id: 'acme', roles: '' }, mapping)?.roles).toBeUndefined()
    expect(mapClaims({ sub: 'u', org_id: 'acme', roles: 'a  b,c' }, mapping)?.roles)
      .toEqual(['a', 'b', 'c'])
  })
})
