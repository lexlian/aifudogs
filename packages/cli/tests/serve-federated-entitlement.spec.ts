// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWK, KeyLike } from 'jose'
import { startGateway } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'

/**
 * Claim-mapped federated entitlement through the real composition root.
 *
 * The unit cases prove the evaluator and the config parse; this proves the
 * wiring an operator actually runs: `federated.oidc.entitlements` in the file →
 * `federatedOf` → `LocalIdentity` → the data plane's entitlement gate. A token
 * whose claim matches a rule is served; a token whose claim matches none is
 * refused `403`, never defaulted.
 */

const issuer = 'https://idp.example.com'
const audience = 'https://gateway.example.com'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A mutable JWKS endpoint on an ephemeral port. */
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
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-federated-entitlement-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A token the configured IdP would issue. */
async function tokenFor(privateKey: KeyLike, kid: string, claims: Record<string, unknown>): Promise<string> {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', kid })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject('user-1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(privateKey)
}

describe('federated entitlement through aifudogs serve', () => {
  it('serves a mapped caller and refuses an unmapped one', async () => {
    const key = await generateKeyPair('EdDSA', { extractable: true })
    const jwk = await exportJWK(key.publicKey)
    const jwksUri = await jwksServer({ keys: [{ ...jwk, kid: 'k1', alg: 'EdDSA' }] })

    const directory = await workspace()
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'acme' }, keys: [] }))
    // The registry travels beside the config (D69): one provider, one model,
    // one virtual model, so a VM grant has a live pair to expand.
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: mock-chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_chat',
      '    models:',
      '      - model: mock-chat',
      '',
    ].join('\n'))

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      identityFile,
      federated: {
        oidc: {
          issuer,
          audience,
          jwksUri,
          mapping: { orgId: 'org' },
          entitlements: [{
            claim: 'groups',
            values: ['llm-users'],
            virtualModels: ['v_chat'],
            operations: ['chat:complete', 'models:list'],
          }],
        },
      },
    }

    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      only: 'data-plane',
    })
    cleanup.push(() => gateway.dispose())
    const get = async (token: string): Promise<Response> =>
      await fetch(`${gateway.base}/v1/models`, { headers: { authorization: `Bearer ${token}` } })
    const chat = async (token: string): Promise<Response> =>
      await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'v_chat', messages: [{ role: 'user', content: 'hi' }] }),
      })

    // The token names the claim value a rule matches: the rule's lists become
    // the principal's entitlement, so discovery answers with the entitled
    // address and a chat call is served by the registry's mock provider.
    const token = await tokenFor(key.privateKey, 'k1', { org: 'acme', groups: ['llm-users'] })
    const mapped = await get(token)
    expect(mapped.status).toBe(200)
    const body = await mapped.json() as { data: Array<{ id: string }> }
    expect(body.data.map(model => model.id)).toEqual(['v_chat'])
    expect((await chat(token)).status).toBe(200)

    // The same IdP, a claim value no rule names: authenticated, and refused by
    // the entitlement gate — not a default grant.
    const unmapped = await chat(await tokenFor(key.privateKey, 'k1', { org: 'acme', groups: ['contractors'] }))
    expect(unmapped.status).toBe(403)
    await expect(unmapped.json()).resolves.toMatchObject({
      error: { code: 'forbidden', details: { code: 'no_covering_grant' } },
    })
  }, 20_000)
})
