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
import type { ControlPlaneApiOptions, ProviderHealthReport } from '@aifudogs/gateway-control'

/** The port shape, read from the option so the test cannot drift from it. */
type ProviderHealthPort = NonNullable<ControlPlaneApiOptions['providerHealth']>

const policySigner = createHmacSigner('provider-health-api-test')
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

const report: ProviderHealthReport = {
  provider: 'omlx',
  state: 'loading',
  detail: 'http 503 (the runtime is loading or swapping a model)',
  latencyMs: 12,
  checkedAt: '2026-11-23T00:00:00.000Z',
  required: true,
}

const body = { provider: 'omlx' }

async function setup(port?: ProviderHealthPort): Promise<{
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
    ...(port === undefined ? {} : { providerHealth: port }),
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
    path: '/admin/registry/provider-health',
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    body: payload,
  }
}

describe('provider-health probe API', () => {
  it('returns the injected port’s named observation verbatim', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, body))

    expect(response.status).toBe(200)
    expect(response.body).toEqual(report)
    expect(port).toHaveBeenCalledTimes(1)
    expect(port).toHaveBeenCalledWith(body)
  })

  it('refuses anonymous callers and callers without policy:read before calling the port', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)

    const anonymous = await api.handle(post(undefined, body))
    expect(anonymous.status).toBe(401)

    const stranger = await tokenFor(sessions, 'stranger@acme')
    const forbidden = await api.handle(post(stranger, body))
    expect(forbidden.status).toBe(403)
    expect(port).not.toHaveBeenCalled()

    const viewer = await tokenFor(sessions, 'viewer@acme')
    const allowed = await api.handle(post(viewer, body))
    expect(allowed.status).toBe(200)
    expect(port).toHaveBeenCalledTimes(1)
  })

  it('validates strictly: only a non-empty provider id crosses the wire', async () => {
    const port = vi.fn(async () => report)
    const { api, sessions } = await setup(port)
    const admin = await tokenFor(sessions, 'admin@acme')
    const malformed: readonly [payload: unknown, field: string][] = [
      [undefined, 'needs an object'],
      [{ provider: 'omlx', baseUrl: 'http://127.0.0.1:8000/health' }, 'unsupported field "baseUrl"'],
      [{ provider: 'omlx', healthPath: '/health' }, 'unsupported field "healthPath"'],
      [{ provider: 'omlx', url: 'http://127.0.0.1:8000/health' }, 'unsupported field "url"'],
      [{}, 'needs a non-empty "provider"'],
      [{ provider: '  ' }, 'needs a non-empty "provider"'],
      [{ provider: 42 }, 'needs a non-empty "provider"'],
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

  it('answers 501 not_configured when no port was injected', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, body))

    expect(response.status).toBe(501)
    expect((response.body as { error: { code: string; message: string } }).error).toMatchObject({
      code: 'not_configured',
      message: expect.stringContaining('not configured'),
    })
  })

  it('answers 501 when the port cannot resolve a probe for the provider', async () => {
    const { api, sessions } = await setup(async () => undefined)
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, { provider: 'unknown' }))

    expect(response.status).toBe(501)
    expect((response.body as { error: { code: string } }).error.code).toBe('not_configured')
  })

  it('validates before checking configuration, so a bad body stays a client error', async () => {
    const { api, sessions } = await setup()
    const admin = await tokenFor(sessions, 'admin@acme')

    const response = await api.handle(post(admin, { provider: '' }))

    expect(response.status).toBe(400)
    expect((response.body as { error: { code: string } }).error.code).toBe('invalid_request')
  })
})
