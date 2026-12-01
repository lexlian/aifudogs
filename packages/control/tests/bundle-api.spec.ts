// SPDX-License-Identifier: Apache-2.0
/**
 * The ten gateway-config-bundle admin routes (§10.4 of
 * unified-config-bundles-design.md).
 *
 * They reuse `policy:read` / `policy:write` and `kind: 'policy'`, answer 501
 * when no port is wired, map the port's typed refusals to 409/400, redact the
 * history document, and replace the generic `admin.changed` notice with an
 * explicit `config.activate` audit row on activate/rollback.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import type { AdminAudit, ControlPlaneStore } from '../src/index.ts'
import { ControlPlaneStore as ControlPlaneStoreClass, SqliteDatabase } from '../src/index.ts'
import { ControlPlaneApi, ApiBundleError } from '../src/api.ts'
import { GatewayError } from '@aifudogs/gateway-core'
import type { BundlePublishModePort, GatewayBundleApiPort, GatewayBundleProjection } from '../src/api.ts'
import { defineControlPlaneServer } from '../src/server.ts'
import type { ControlPlaneServerOptions } from '../src/server.ts'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

/** A bundle envelope just shaped enough for the API to forward verbatim. */
function envelope(version: number): Record<string, unknown> {
  return {
    formatVersion: 1,
    version,
    generation: `sha256:${version}`,
    compiledAt: '2026-11-23T10:00:00Z',
    sections: {},
    artifactDependencies: [],
    kid: 'gateway-config-2026-11',
    signature: 'ed25519:sig',
  }
}

/** An in-memory bundle port with overridable behaviour and call recording. */
function bundlePort(overrides: Partial<GatewayBundleApiPort> = {}): GatewayBundleApiPort {
  return {
    current: vi.fn(async () => envelope(7) as never),
    versions: vi.fn(async () => [{ version: 7, state: 'activated' }]),
    version: vi.fn(async () => ({ ...envelope(7), secret: 'do-not-leak' })),
    createDraft: vi.fn(async () => ({ version: 8, state: 'draft' })),
    validate: vi.fn(async () => ({ ok: true })),
    approve: vi.fn(async () => ({ approved: true })),
    activate: vi.fn(async () => ({ version: 8, active: 8 })),
    rollback: vi.fn(async () => ({ version: 9, active: 9 })),
    instances: vi.fn(async () => [{ instanceId: 'i-1', appliedVersion: 7 }]),
    ack: vi.fn(async () => ({ recorded: true })),
    approvals: vi.fn(async () => [{ version: 7, principalId: 'admin@acme', at: '2026-11-23T10:00:00Z' }]),
    publishNow: vi.fn(async () => ({ ok: true, activeVersion: 8, generation: 'sha256:8' })),
    ...overrides,
  }
}

interface Harness {
  readonly api: ControlPlaneApi
  readonly audit: AdminAudit & { append: ReturnType<typeof vi.fn> }
  readonly events: Array<{ type: string; data: unknown }>
  readonly port: GatewayBundleApiPort
}

function build(overrides: {
  /** `null` explicitly omits the port, to exercise the 501 answer. */
  readonly port?: GatewayBundleApiPort | null
  readonly projection?: () => GatewayBundleProjection | undefined
  readonly authorize?: (request: unknown) => { allowed: boolean; reason?: string }
  readonly mode?: BundlePublishModePort
  readonly store?: ControlPlaneStore
} = {}): Harness {
  const audit = {
    append: vi.fn(async () => {}),
    query: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  } as unknown as AdminAudit & { append: ReturnType<typeof vi.fn> }
  const events: Array<{ type: string; data: unknown }> = []
  const port = overrides.port ?? bundlePort()
  const api = new ControlPlaneApi({
    store: overrides.store ?? ({} as ControlPlaneStore),
    audit,
    policy: {
      authorize: (request) => overrides.authorize?.(request) ?? { allowed: true, reason: 'role_grant' },
      effectiveScope: (_principal, orgId) => ({ orgId }),
    },
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === 'admin-token' ? ADMIN : undefined
    },
    gatewayBundle: overrides.port === null ? undefined : port,
    ...(overrides.projection === undefined ? {} : { bundleProjection: overrides.projection }),
    ...(overrides.mode === undefined ? {} : { bundlePublishMode: overrides.mode }),
    onEvent: (type, data) => { events.push({ type, data }) },
  })
  return { api, audit, events, port }
}

function request(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, token = 'admin-token') {
  return { method, path, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body }) }
}

/** All eleven bundle routes with the path parameters filled in. */
const ROUTES: ReadonlyArray<readonly ['GET' | 'POST' | 'PUT', string]> = [
  ['GET', '/admin/bundle'],
  ['GET', '/admin/bundle/versions'],
  ['GET', '/admin/bundle/instances'],
  ['POST', '/admin/bundle/instances'],
  ['POST', '/admin/bundle/drafts'],
  ['GET', '/admin/bundle/versions/7'],
  ['POST', '/admin/bundle/versions/7/validate'],
  ['POST', '/admin/bundle/versions/7/approve'],
  ['GET', '/admin/bundle/versions/7/approvals'],
  ['POST', '/admin/bundle/versions/7/activate'],
  ['POST', '/admin/bundle/versions/7/rollback'],
  ['GET', '/admin/bundle/mode'],
  ['PUT', '/admin/bundle/mode'],
  ['POST', '/admin/bundle/publish'],
]

describe('gateway config bundle admin routes (§10.4)', () => {
  it('registers every bundle route with policy authority and no new resource kind', () => {
    const { api } = build()
    const routes = api.routeTable.filter(route => route.template.startsWith('/admin/bundle'))
    expect(routes.map(route => [route.method, route.template])).toEqual(
      ROUTES.map(([method, path]) => [method, path.replace('/7', '/:v')]),
    )
    for (const route of routes) {
      expect(route.kind).toBe('policy')
      expect(['policy:read', 'policy:write']).toContain(route.action)
      expect(route.retired).toBe(false)
    }
    // Reads and writes use the existing capabilities.
    expect(routes.find(route => route.template.endsWith('/activate'))?.action).toBe('policy:write')
    expect(routes.find(route => route.template.endsWith('/versions'))?.action).toBe('policy:read')
  })

  it('requires a credential and a matching grant on every route', async () => {
    const { api } = build()
    for (const [method, path] of ROUTES) {
      const anonymous = await api.handle({ method, path, headers: {} })
      expect(anonymous.status, `${method} ${path} anonymous`).toBe(401)
      const noGrant = await api.handle({
        method, path,
        headers: { authorization: 'Bearer stranger' },
      })
      expect(noGrant.status, `${method} ${path} without a grant`).toBe(401)
    }
    // A caller who authenticates but is denied by the policy gets a 403.
    const denied = build({ authorize: () => ({ allowed: false, reason: 'explicit_deny' }) })
    for (const [method, path] of ROUTES) {
      const result = await denied.api.handle(request(method, path))
      expect(result.status, `${method} ${path} denied`).toBe(403)
    }
  })

  it('answers 501 not_configured on every route when no port is wired', async () => {
    const { api } = build({ port: null })
    for (const [method, path] of ROUTES) {
      const result = await api.handle(request(method, path, method === 'GET' ? undefined : { reason: 'x', instanceId: 'i-1' }))
      expect(result.status, `${method} ${path}`).toBe(501)
      expect((result.body as { error: { code: string } }).error.code).toBe('not_configured')
    }
  })

  it('reads and writes the strict-version mode, auditing the change', async () => {
    const view = {
      strictVersionMode: true,
      source: 'bootstrap' as const,
      locked: false,
      deployEnv: 'test' as const,
    }
    const mode: BundlePublishModePort = {
      read: vi.fn(async () => view),
      set: vi.fn(async (strictVersionMode: boolean) => ({ ...view, strictVersionMode, source: 'override' as const })),
    }
    const { api, audit } = build({ mode })

    expect((await api.handle(request('GET', '/admin/bundle/mode'))).body).toEqual(view)

    // With a real store the read also carries the retention cap the
    // Rollback menu reports, from the same config `doctor` prints.
    const store = new ControlPlaneStoreClass(new SqliteDatabase(':memory:'), { keepVersions: 7 })
    const withCap = build({ mode, store })
    expect((await withCap.api.handle(request('GET', '/admin/bundle/mode'))).body).toMatchObject({ keepVersions: 7 })

    const written = await api.handle(request('PUT', '/admin/bundle/mode', { strictVersionMode: false }))
    expect(written.status).toBe(200)
    expect(written.body).toMatchObject({ strictVersionMode: false, source: 'override' })
    expect(mode.set).toHaveBeenCalledWith(false, ADMIN.principalId)
    expect(audit.append).toHaveBeenCalledWith(expect.objectContaining({
      action: 'config.strict_mode.changed',
      actor: ADMIN.principalId,
    }))
    expect((await api.handle(request('PUT', '/admin/bundle/mode', { strictVersionMode: 'yes' }))).status).toBe(400)
  })

  it('answers 403 when the mode is locked on', async () => {
    const mode: BundlePublishModePort = {
      read: vi.fn(async () => ({ strictVersionMode: true, source: 'prod-locked' as const, locked: true, deployEnv: 'prod' as const })),
      set: vi.fn(async () => { throw new GatewayError('forbidden', 'strictVersionMode is locked on in prod') }),
    }
    const { api } = build({ mode })
    const result = await api.handle(request('PUT', '/admin/bundle/mode', { strictVersionMode: false }))
    expect(result.status).toBe(403)
    expect(result.body).toMatchObject({ error: { code: 'forbidden' } })
  })

  it('auto-publishes through the in-one-request route', async () => {
    const publishNow = vi.fn(async () => ({ ok: true, activeVersion: 9, generation: 'sha256:9' }))
    const { api } = build({ port: bundlePort({ publishNow }) })
    const result = await api.handle(request('POST', '/admin/bundle/publish', {
      document: { maxAttempts: 3 },
      reason: 'off-mode change',
    }))
    expect(result.status).toBe(200)
    expect(publishNow).toHaveBeenCalledWith({
      document: { maxAttempts: 3 },
      actor: ADMIN.principalId,
      reason: 'off-mode change',
    })
  })

  it('returns the current bundle, history, instances and approvals', async () => {
    const { api } = build()
    expect((await api.handle(request('GET', '/admin/bundle'))).body).toMatchObject({ version: 7 })
    expect((await api.handle(request('GET', '/admin/bundle/versions'))).body).toMatchObject([{ version: 7 }])
    expect((await api.handle(request('GET', '/admin/bundle/instances'))).body).toMatchObject([{ instanceId: 'i-1' }])
    expect((await api.handle(request('GET', '/admin/bundle/versions/7/approvals'))).body).toMatchObject([{ principalId: 'admin@acme' }])
  })

  it('redacts secret-looking fields in the history document but not the current signed bundle', async () => {
    const { api } = build()
    const history = await api.handle(request('GET', '/admin/bundle/versions/7'))
    expect((history.body as { secret: string }).secret).toBe('[redacted]')
    const current = await api.handle(request('GET', '/admin/bundle'))
    expect((current.body as { formatVersion: number }).formatVersion).toBe(1)
    expect((current.body as { secret?: string }).secret).toBeUndefined()
  })

  it('maps a compare-and-swap conflict to 409 version_conflict', async () => {
    const { api } = build({
      port: bundlePort({
        activate: vi.fn(async () => { throw new ApiBundleError('version_conflict', 'active version changed', { expected: 6, actual: 7 }) }),
      }),
    })
    const result = await api.handle(request('POST', '/admin/bundle/versions/8/activate', { expectedActive: 6, reason: 'ship it' }))
    expect(result.status).toBe(409)
    expect((result.body as { error: { code: string; details: unknown } }).error).toMatchObject({
      code: 'version_conflict',
      details: { expected: 6, actual: 7 },
    })
  })

  it('propagates a stale-target activation refusal as 409 version_conflict without recording an activation', async () => {
    const { api, audit, events } = build({
      port: bundlePort({
        activate: vi.fn(async (version: number) => {
          throw new ApiBundleError('version_conflict', `bundle version ${version} is not newer than the active version 7`, { version, active: 7 })
        }),
      }),
    })
    const result = await api.handle(request('POST', '/admin/bundle/versions/6/activate', { reason: 'replay' }))
    expect(result.status).toBe(409)
    expect((result.body as { error: { code: string; details: unknown } }).error).toMatchObject({
      code: 'version_conflict',
      details: { version: 6, active: 7 },
    })
    const activations = audit.append.mock.calls.map(([entry]) => entry as { action: string })
    expect(activations.some(entry => entry.action === 'config.activate')).toBe(false)
    expect(events).toEqual([])
  })

  it('maps the other typed refusals to named 400s', async () => {
    for (const code of ['artifact_unresolved', 'price_write_frozen', 'approval_required', 'not_validated'] as const) {
      const { api } = build({
        port: bundlePort({
          validate: vi.fn(async () => { throw new ApiBundleError(code, `${code} refused`) }),
        }),
      })
      const result = await api.handle(request('POST', '/admin/bundle/versions/7/validate'))
      expect(result.status, code).toBe(400)
      expect((result.body as { error: { code: string } }).error.code).toBe(code)
    }
  })

  it('appends an explicit config.activate audit on activate and rollback, never a generic admin.changed', async () => {
    const { api, audit, events } = build()
    await api.handle(request('POST', '/admin/bundle/versions/8/activate', { expectedActive: 7, reason: 'ship v8' }))
    await api.handle(request('POST', '/admin/bundle/versions/6/rollback', { expectedActive: 8, reason: 'revert' }))
    const activations = audit.append.mock.calls.map(([entry]) => entry as { action: string; payload: string })
    expect(activations).toHaveLength(2)
    expect(activations.map(entry => entry.action)).toEqual(['config.activate', 'config.activate'])
    expect(activations[0]!.payload).toContain('ship v8')
    expect(activations[1]!.payload).toContain('revert')
    expect(events.map(event => event.type)).toEqual(['bundle.version.activated', 'bundle.version.rolled_back'])
    expect(events.some(event => event.type === 'admin.changed')).toBe(false)
  })

  it('does not append a generic success audit on read routes', async () => {
    const { api, audit } = build()
    await api.handle(request('GET', '/admin/bundle'))
    expect(audit.append).not.toHaveBeenCalled()
  })

  it('passes the actor and the CAS token through to the port', async () => {
    const port = bundlePort()
    const { api } = build({ port })
    await api.handle(request('POST', '/admin/bundle/versions/8/activate', { expectedActive: 7, reason: 'ship' }))
    expect(port.activate).toHaveBeenCalledWith(8, { actor: 'admin@acme', expectedActive: 7, reason: 'ship' })
    await api.handle(request('POST', '/admin/bundle/drafts', { from: 7 }))
    expect(port.createDraft).toHaveBeenCalledWith({ from: 7, actor: 'admin@acme' })
    await api.handle(request('POST', '/admin/bundle/instances', { instanceId: 'i-2', appliedVersion: 7 }))
    expect(port.ack).toHaveBeenCalledWith({ instanceId: 'i-2', appliedVersion: 7, orgId: 'acme' })
  })

  it('forwards --force on rollback and maps the credential refusal to a named 400', async () => {
    const port = bundlePort()
    const { api } = build({ port })
    await api.handle(request('POST', '/admin/bundle/versions/6/rollback', { reason: 'revert', force: true }))
    expect(port.rollback).toHaveBeenCalledWith(6, { actor: 'admin@acme', reason: 'revert', force: true })

    const refusing = build({
      port: bundlePort({
        rollback: vi.fn(async () => {
          throw new ApiBundleError('keys_would_be_revoked', 'rollback would revoke 1 active key', {
            version: 3,
            keys: [{ id: 'k2', name: 'two' }],
          })
        }),
      }),
    })
    const refused = await refusing.api.handle(request('POST', '/admin/bundle/versions/3/rollback', { reason: 'revert' }))
    expect(refused.status).toBe(400)
    expect((refused.body as { error: { code: string; details: unknown } }).error).toMatchObject({
      code: 'keys_would_be_revoked',
      details: { version: 3, keys: [{ id: 'k2', name: 'two' }] },
    })
  })

  it('refuses a non-boolean force body before calling the port', async () => {
    const port = bundlePort()
    const { api } = build({ port })
    const result = await api.handle(request('POST', '/admin/bundle/versions/6/rollback', { reason: 'revert', force: 'yes' }))
    expect(result.status).toBe(400)
    expect(port.rollback).not.toHaveBeenCalled()
  })

  it('refuses malformed versions and a missing activation reason', async () => {
    const { api } = build()
    const badVersion = await api.handle(request('GET', '/admin/bundle/versions/nope'))
    expect(badVersion.status).toBe(400)
    const noReason = await api.handle(request('POST', '/admin/bundle/versions/7/activate', {}))
    expect(noReason.status).toBe(400)
    const noInstance = await api.handle(request('POST', '/admin/bundle/instances', {}))
    expect(noInstance.status).toBe(400)
  })
})

/** A tiny fake of the web-server host, enough to drive one exact SSE route. */
function bundleStreamFixture(withDistribution: boolean) {
  const handlers = new Map<string, (request: IncomingMessage, response: ServerResponse) => void>()
  let dispose = (): void => {}
  const listeners: Array<(bundle: GatewayConfigBundle) => void> = []
  const { api } = build()
  const options: ControlPlaneServerOptions = {
    api,
    ...(withDistribution
      ? {
        gatewayBundleDistribution: {
          bundle: () => envelope(7) as unknown as GatewayConfigBundle,
          subscribe: (listener) => {
            listeners.push(listener)
            return () => { listeners.splice(listeners.indexOf(listener), 1) }
          },
          authorize: async (headers) => headers.authorization === 'Bearer dist'
            ? 'ok' as const
            : headers.authorization === undefined ? 'unauthorized' as const : 'forbidden' as const,
        },
      }
      : {}),
  }
  defineControlPlaneServer(options).apply({
    webServer: {
      register(route: { kind: string; path: string; handler: (req: IncomingMessage, res: ServerResponse) => void }) {
        const key = `${route.kind} ${route.path}`
        handlers.set(key, route.handler)
        return () => { handlers.delete(key) }
      },
    },
    effect(callback: () => () => void) { dispose = callback() },
  } as never)
  return { handlers, listeners, dispose }
}

/** Drive the SSE route and capture its headers and frames. */
async function openBundleStream(fixture: ReturnType<typeof bundleStreamFixture>, auth?: string) {
  const handler = fixture.handlers.get('exact /admin/gateway-bundle/stream')
  if (handler === undefined) throw new Error('the bundle stream was not registered')
  let settle!: () => void
  const settled = new Promise<void>((resolve) => { settle = resolve })
  const state = { status: 0, headers: {} as Record<string, unknown>, writes: [] as string[], ended: false }
  const closeListeners: Array<() => void> = []
  const req = {
    method: 'GET',
    url: '/admin/gateway-bundle/stream',
    headers: auth === undefined ? {} : { authorization: `Bearer ${auth}` },
    on(event: string, listener: () => void) {
      if (event === 'close') closeListeners.push(listener)
      return req
    },
  } as unknown as IncomingMessage
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) { state.status = status; Object.assign(state.headers, headers); settle(); return res },
    write(chunk: string) { state.writes.push(chunk); settle(); return true },
    end() { state.ended = true; settle(); return res },
    get writableEnded() { return state.ended },
    get destroyed() { return state.ended },
    on() { return res },
  } as unknown as ServerResponse
  handler(req, res)
  await settled
  return { state, close: () => { for (const listener of closeListeners) listener() } }
}

describe('gateway bundle SSE stream (§10.4)', () => {
  it('is not mounted without a port, and is 401 anonymous / 403 forbidden with one', async () => {
    expect(bundleStreamFixture(false).handlers.has('exact /admin/gateway-bundle/stream')).toBe(false)
    const fixture = bundleStreamFixture(true)
    expect((await openBundleStream(fixture)).state.status).toBe(401)
    expect((await openBundleStream(fixture, 'wrong')).state.status).toBe(403)
    fixture.dispose()
  })

  it('streams bundle events with unbuffered headers and unsubscribes on close', async () => {
    const fixture = bundleStreamFixture(true)
    const { state, close } = await openBundleStream(fixture, 'dist')
    expect(state.status).toBe(200)
    expect(state.headers['content-type']).toBe('text/event-stream')
    expect(state.headers['x-accel-buffering']).toBe('no')
    expect(state.writes[0]).toContain('event: bundle')
    expect(state.writes[0]).toContain('"version":7')
    fixture.listeners[0]?.(envelope(8) as unknown as GatewayConfigBundle)
    expect(state.writes[1]).toContain('"version":8')
    expect(fixture.listeners).toHaveLength(1)
    close()
    expect(fixture.listeners).toHaveLength(0)
    fixture.dispose()
  })
})
