// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ControlPlaneApiOptions, ProviderModelsReport } from '@aifudogs/gateway-control'

/** The port shape, read from the option so the test cannot drift from it. */
type ProviderModelsPort = NonNullable<ControlPlaneApiOptions['providerModels']>

const policySigner = createHmacSigner('provider-discovery-api-test')
const policyDocument: PolicyDocument = {
  roles: [
    { name: 'admin', actions: ['*'], resources: ['*'] },
    { name: 'viewer', actions: ['policy:read'], resources: ['*'] },
  ],
  grants: [
    { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
    { principalId: 'viewer@acme', role: 'viewer', scope: 'acme' },
  ],
  denies: [],
  abac: [],
}

const report: ProviderModelsReport = {
  provider: 'omlx',
  baseUrl: 'http://127.0.0.1:8000/v1',
  models: [
    { id: 'gemma-4-e4b-it-4bit', ownedBy: 'omlx' },
    { id: 'whisper-large-v3', maxModelLen: 8192 },
  ],
  capabilitiesInferred: false,
  warning: 'the provider list carries ids only: capabilities are not inferred from it',
}

const body = {
  id: 'omlx',
  baseUrl: 'http://127.0.0.1:8000/v1',
  credentialRef: 'OMLX_API_KEY',
}

async function setup(port?: ProviderModelsPort): Promise<{
  readonly api: ControlPlaneApi
  readonly sessions: MemorySessionStore
}> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  const audit = new SqliteAdminAudit(database)
  const policyBundle = compilePolicyBundle(1, policyDocument, policySigner)
  const policy = await PolicyEvaluator.create(policyBundle, { signer: policySigner })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    ...(port === undefined ? {} : { providerModels: port }),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions }
}

async function tokenFor(sessions: MemorySessionStore, principalId: string): Promise<string> {
  return (await sessions.create({
    principalId,
    principalType: 'user',
    orgId: 'acme',
    roles: [],
  })).token
}

function post(token: string | undefined, payload: unknown) {
  return {
    method: 'POST' as const,
    path: '/admin/registry/provider-models',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    body: payload,
  }
}

describe('provider-model discovery API', () => {
  it('returns the injected port’s ids-only report and forwards a reference, never a value', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, body))

    expect(response.status).toBe(200)
    expect(response.body).toEqual(report)
    expect(port).toHaveBeenCalledTimes(1)
    expect(port).toHaveBeenCalledWith(body)
    const wire = JSON.stringify(response.body)
    expect(wire).not.toContain('credentialRef')
    expect(wire).not.toContain('capabilities":')
  })

  it('refuses anonymous callers and callers without policy:read before calling the port', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)

    const anonymous = await api.handle(post(undefined, body))
    expect(anonymous.status).toBe(401)

    const stranger = await tokenFor(sessions, 'stranger@acme')
    const unauthorized = await api.handle(post(stranger, body))
    expect(unauthorized.status).toBe(403)
    expect(port).not.toHaveBeenCalled()

    // The route is a read: `policy:read` is the capability it needs.
    const viewer = await tokenFor(sessions, 'viewer@acme')
    const allowed = await api.handle(post(viewer, body))
    expect(allowed.status).toBe(200)
    expect(port).toHaveBeenCalledTimes(1)
  })

  it('names the offending field on every malformed body', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const malformed: readonly [payload: unknown, field: string][] = [
      [undefined, 'needs an object'],
      [{ ...body, apiKey: 'sk-secret' }, 'unsupported field "apiKey"'],
      [{ ...body, id: '  ' }, 'needs an id'],
      [{ ...body, baseUrl: '' }, 'needs a baseUrl'],
      [{ ...body, baseUrl: 'not-a-url' }, 'valid HTTP(S) baseUrl'],
      [{ ...body, baseUrl: 'ftp://example.test/models' }, 'credential-free HTTP(S) baseUrl'],
      [{ ...body, baseUrl: 'https://user:pass@example.test/v1' }, 'credential-free HTTP(S) baseUrl'],
      [{ ...body, baseUrl: 'https://example.test/v1?key=sk-secret' }, 'credential-free HTTP(S) baseUrl'],
      [{ ...body, baseUrl: 'https://example.test/v1#fragment' }, 'credential-free HTTP(S) baseUrl'],
      [{ ...body, credentialRef: '' }, 'needs a credentialRef'],
      [{ ...body, credentialRef: 42 }, 'needs a credentialRef'],
    ]
    for (const [payload, expected] of malformed) {
      const response = await api.handle(post(admin, payload))
      expect(response.status, expected).toBe(400)
      const error = (response.body as { error: { code: string; message: string } }).error
      expect(error.code).toBe('invalid_request')
      expect(error.message).toContain(expected)
    }
    expect(port).not.toHaveBeenCalled()
  })

  it('answers 501 not_configured when no discovery port was injected', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, body))

    expect(response.status).toBe(501)
    expect((response.body as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'not_configured',
      message: expect.stringContaining('not configured'),
    })
  })

  it('validates before checking configuration, so a bad body stays a client error', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, { ...body, credentialRef: '' }))

    expect(response.status).toBe(400)
    expect((response.body as { error: { code: string } }).error.code).toBe('invalid_request')
  })

  it('maps a failing provider to 502 upstream_error without echoing the upstream error', async () => {
    const secret = 'sk-do-not-leak-this-value'
    const port: ProviderModelsPort = async () => {
      throw new Error(`upstream rejected ${secret}`)
    }
    const { api, sessions } = await setup(port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, body))

    expect(response.status).toBe(502)
    expect((response.body as { error: { code: string; details: { provider: string } } }).error).toMatchObject({
      code: 'upstream_error',
      details: { provider: 'omlx' },
    })
    expect(JSON.stringify(response.body)).not.toContain(secret)
  })
})
