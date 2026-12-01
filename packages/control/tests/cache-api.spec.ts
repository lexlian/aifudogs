// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane's cache tools (D-C2).
 *
 * The console, the CLI and the data plane all call one linter and one advisor.
 * This proves the control-plane half: the lint answers with the same spans the
 * CLI prints, and the advisor prices from the registry bundle the control plane
 * distributes rather than from a caller-supplied multiplier.
 */

import { describe, expect, it } from 'vitest'
import { economicsFor } from '@aifudogs/gateway-cache'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument, Subject } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest, RegistryPublicationPort, RegistryPublishedSnapshot } from '@aifudogs/gateway-control'

const signer = createHmacSigner('cache-api-test')

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/** A registry bundle with a priced model and one whose card has no read discount. */
function bundle(): RegistryPublishedSnapshot {
  return {
    format: 1,
    alg: 'Ed25519',
    generation: 3,
    providers: [],
    models: [
      { id: 'priced-chat', pricing: { inputPer1k: 0.01, outputPer1k: 0.03, cacheReadPer1k: 0.001, cacheWritePer1k: 0.0125 } },
      { id: 'flat-chat', pricing: { inputPer1k: 0.02, outputPer1k: 0.04 } },
      { id: 'free-chat' },
    ],
    signature: 'test',
  }
}

async function build(options: { readonly withRegistry: boolean } = { withRegistry: true }): Promise<{
  api: ControlPlaneApi
  sessions: MemorySessionStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const registry: RegistryPublicationPort | undefined = options.withRegistry
    ? {
      signer,
      current: () => bundle(),
      publish: async () => { throw new Error('not used') },
    }
    : undefined
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(registry === undefined ? {} : { registry }),
    authenticate: async (headers): Promise<Subject | undefined> => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions }
}

async function token(sessions: MemorySessionStore): Promise<string> {
  const minted = await sessions.create({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: [] })
  return minted.token
}

const lintRequest = (bearer: string | undefined, text: unknown): ApiRequest => ({
  method: 'POST',
  path: '/admin/cache/lint',
  headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
  body: { text },
})

const economicsRequest = (bearer: string, query: Record<string, string>): ApiRequest => ({
  method: 'GET',
  path: '/admin/cache/economics',
  headers: { authorization: `Bearer ${bearer}` },
  query,
})

describe('the cache tools on the control plane (D-C2)', () => {
  it('refuses an unauthenticated lint', async () => {
    const { api } = await build()
    const response = await api.handle(lintRequest(undefined, 'hello'))
    expect(response.status).toBe(401)
  })

  it('reports the exact span of a volatile token', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(lintRequest(await token(sessions), [
      'You are helpful.',
      'Generated at 2026-11-10T12:34:56Z.',
    ].join('\n')))
    expect(response.status).toBe(200)
    const body = response.body as { clean: boolean; findings: Array<{ kind: string; line: number; column: number; text: string }> }
    expect(body.clean).toBe(false)
    expect(body.findings).toHaveLength(1)
    expect(body.findings[0]).toMatchObject({ kind: 'timestamp', line: 2, column: 14, text: '2026-11-10T12:34:56Z' })
  })

  it('rejects a lint with no text', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(lintRequest(await token(sessions), ''))
    expect(response.status).toBe(400)
    expect((response.body as { error: { message: string } }).error.message).toMatch(/non-empty "text"/)
  })

  it('prices a prefix from the published registry card', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(economicsRequest(await token(sessions), {
      model: 'priced-chat',
      prefixTokens: '100000',
      calls: '5',
    }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      model: 'priced-chat',
      inputPer1M: 10,
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      noCacheMicros: 5_000_000,
      cachedMicros: 1_650_000,
      worthwhile: true,
      breakEven: { reads: 1 },
    })
  })

  it('ships the exact bytes the shared advisor produces', async () => {
    const { api, sessions } = await build()
    const query = { model: 'priced-chat', prefixTokens: '100000', calls: '5' }
    const response = await api.handle(economicsRequest(await token(sessions), query))
    expect(response.status).toBe(200)
    const expected = economicsFor('priced-chat', 100_000, 5, model => (
      model === 'priced-chat'
        ? { inputPer1k: 0.01, cacheReadPer1k: 0.001, cacheWritePer1k: 0.0125 }
        : undefined
    ))
    expect(JSON.stringify(response.body)).toBe(JSON.stringify(expected))
  })

  it('says a card with no read discount cannot pay off', async () => {
    const { api, sessions } = await build()
    const response = await api.handle(economicsRequest(await token(sessions), {
      model: 'flat-chat',
      prefixTokens: '100000',
      calls: '5',
    }))
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      worthwhile: false,
      breakEven: null,
      reason: 'the rate card prices cache reads at or above the input rate',
    })
  })

  it('names an unpriced or unknown model', async () => {
    const { api, sessions } = await build()
    const bearer = await token(sessions)
    const unpriced = await api.handle(economicsRequest(bearer, { model: 'free-chat', prefixTokens: '1000', calls: '2' }))
    expect(unpriced.status).toBe(400)
    expect((unpriced.body as { error: { message: string } }).error.message).toMatch(/no input price/)
    const unknown = await api.handle(economicsRequest(bearer, { model: 'nope', prefixTokens: '1000', calls: '2' }))
    expect(unknown.status).toBe(400)
    expect((unknown.body as { error: { message: string } }).error.message).toMatch(/no model "nope"/)
  })

  it('answers 501 when no registry bundle has been published', async () => {
    const { api, sessions } = await build({ withRegistry: false })
    const response = await api.handle(economicsRequest(await token(sessions), {
      model: 'priced-chat',
      prefixTokens: '1000',
      calls: '2',
    }))
    expect(response.status).toBe(501)
  })
})
