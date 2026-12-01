// SPDX-License-Identifier: Apache-2.0
/**
 * The browser session and the console listener (D22/D23).
 *
 * A real listener, a real cookie jar and a real CSRF double submit. The test
 * deliberately does not use a browser: the properties are HTTP properties, and
 * the Playwright suite exercises the rendered app separately.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  defineControlPlaneServer,
} from '@aifudogs/gateway-control'

const signer = createHmacSigner('console-cookie-test')
const ADMIN_TOKEN = 'bootstrap-secret'

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

let running: { base: string; sessions: MemorySessionStore; dispose: () => Promise<void> } | undefined
let audit: SqliteAdminAudit | undefined
let emitEvent: ((event: { readonly id: number; readonly type: string; readonly data: string }) => void) | undefined

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-console-'))
  await mkdir(join(directory, 'assets'), { recursive: true })
  await writeFile(join(directory, 'index.html'), '<!doctype html><title>console</title><div id="root"></div>')
  await writeFile(join(directory, 'assets', 'app.js'), 'export const app = true')

  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const port = webServer.port
  if (port === undefined) throw new Error('the control plane did not bind a port')
  const base = `http://127.0.0.1:${port}`

  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  audit = new SqliteAdminAudit(database)
  const policy = await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    sessions,
    capabilities: () => ['*'],
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })

  const serverFiber = ctx.plugin(defineControlPlaneServer({
    api,
    sessions,
    console: { directory },
    events: {
      authorize: async headers => headers.authorization !== undefined,
      subscribe: (listener) => {
        emitEvent = listener
        return () => { emitEvent = undefined }
      },
    },
    bootstrap: async (token: string) => {
      if (token === ADMIN_TOKEN) {
        return {
          kind: 'claims' as const,
          claims: { principalId: 'admin', principalType: 'user' as const, orgId: 'acme', roles: ['admin'] },
        }
      }
      // The shipped CLI does this after its loopback shortcut; one-time
      // tokens minted for a new user are redeemed through the same exchange.
      const session = await sessions.redeem(token)
      return session === undefined ? undefined : { kind: 'session' as const, session }
    },
  }))
  await serverFiber

  running = {
    base,
    sessions,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
      await database.close()
      await rm(directory, { recursive: true, force: true })
    },
  }
})

afterAll(async () => {
  await running?.dispose()
})

interface CookieJar {
  readonly session: string
  readonly csrf: string
  readonly cookieHeader: string
}

async function bootstrap(base: string): Promise<{ status: number; jar?: CookieJar; body: unknown }> {
  const response = await fetch(`${base}/admin/api/admin/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  })
  const body = await response.json() as unknown
  if (!response.ok) return { status: response.status, body }
  const setCookies = response.headers.getSetCookie()
  const sessionPair = setCookies.find(value => value.startsWith('aifudogs_admin='))
  const csrfPair = setCookies.find(value => value.startsWith('aifudogs_csrf='))
  if (sessionPair === undefined || csrfPair === undefined) throw new Error('the bootstrap did not set both cookies')
  const session = sessionPair.split(';')[0]!
  const csrf = csrfPair.split(';')[0]!
  return { status: response.status, body, jar: { session, csrf: decodeURIComponent(csrf.split('=')[1]!), cookieHeader: `${session}; ${csrf}` } }
}

describe('the console listener and the browser session', () => {
  it('serves the console shell and its hashed assets with a strict CSP', async () => {
    const base = running!.base
    const page = await fetch(`${base}/console`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(page.headers.get('content-security-policy')).toContain("default-src 'self'")
    // The console's type is vendored (D64); a CDN would be blocked by this.
    expect(page.headers.get('content-security-policy')).toContain("font-src 'self'")
    expect(await page.text()).toContain('<div id="root">')

    const missingRoute = await fetch(`${base}/console/keys`)
    expect(missingRoute.status).toBe(200)
    expect(await missingRoute.text()).toContain('<div id="root">')

    const asset = await fetch(`${base}/console/assets/app.js`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('cache-control')).toContain('immutable')
  })

  it('refuses the console data without a session', async () => {
    // Nothing else happens: the refusal leaks no admin data and writes no
    // audit row. An unauthenticated subject never reaches recordAudit, so the
    // trail must be byte-for-byte the same after the request.
    const rowsBefore = await audit!.count({ orgId: 'acme' })
    const response = await fetch(`${running!.base}/admin/api/admin/session`)
    expect(response.status).toBe(401)
    const body = await response.json() as Record<string, unknown>
    expect(body).toEqual({ error: { code: 'unauthenticated', message: expect.any(String) } })
    expect(await audit!.count({ orgId: 'acme' })).toBe(rowsBefore)
  })

  it('trades the loopback token for HttpOnly session and CSRF cookies', async () => {
    const { status, body, jar } = await bootstrap(running!.base)
    expect(status).toBe(200)
    expect(body).toMatchObject({ expiresAt: expect.any(Number) })
    expect(jar!.session).toContain('aifudogs_admin=')

    const response = await fetch(`${running!.base}/admin/api/admin/session`, { headers: { cookie: jar!.cookieHeader } })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ capabilities: ['*'] })
  })

  it('checks an optional principal against the bootstrap token', async () => {
    const base = running!.base
    const exchange = async (principal: string) => fetch(`${base}/admin/api/admin/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN, principal }),
    })
    expect((await exchange('admin')).status).toBe(200)
    const mismatch = await exchange('u.someone.else')
    expect(mismatch.status).toBe(401)
    expect(await mismatch.json()).toMatchObject({ error: { code: 'principal_mismatch' } })
  })

  it('refuses a cookie-authenticated mutation without the double-submit token', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const response = await fetch(`${base}/admin/api/admin/org/departments`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: jar.session, origin: base },
      body: JSON.stringify({ id: 'd-no-csrf', name: 'No CSRF' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'csrf_failed' } })
  })

  it('refuses a cross-origin cookie-authenticated mutation', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const response = await fetch(`${base}/admin/api/admin/org/departments`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: jar.cookieHeader,
        origin: 'http://evil.example',
        'x-csrf-token': jar.csrf,
      },
      body: JSON.stringify({ id: 'd-cross-origin', name: 'Cross Origin' }),
    })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: { code: 'forbidden_origin' } })
  })

  it('streams control-plane events to a cookie-authenticated browser', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const response = await fetch(`${base}/admin/api/admin/events`, { headers: { cookie: jar.cookieHeader } })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const connected = decoder.decode((await reader.read()).value)
    expect(connected).toContain(': connected')

    emitEvent?.({ id: 1, type: 'test.changed', data: '{"ok":true}' })
    const pushed = decoder.decode((await reader.read()).value)
    expect(pushed).toContain('event: test.changed')
    expect(pushed).toContain('data: {"ok":true}')
    await reader.cancel()

    const refused = await fetch(`${base}/admin/api/admin/events`)
    expect(refused.status).toBe(401)
  })

  it('redeems a newly created user\'s one-time token for a role-scoped session', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const created = await fetch(`${base}/admin/api/admin/users`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: jar.cookieHeader,
        origin: base,
        'x-csrf-token': jar.csrf,
      },
      body: JSON.stringify({ userName: 'u.integration.user', capability: 'viewer' }),
    })
    expect(created.status).toBe(200)
    const payload = await created.json() as { token: string; delegation: { principalId: string; capability: string } }
    expect(payload.delegation).toMatchObject({ principalId: 'u.integration.user', capability: 'viewer' })

    const exchange = await fetch(`${base}/admin/api/admin/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: payload.token }),
    })
    expect(exchange.status).toBe(200)
    const cookies = exchange.headers.getSetCookie()
    const session = cookies.find(value => value.startsWith('aifudogs_admin='))
    if (session === undefined) throw new Error('the exchange did not set a session cookie')
    const bearer = session.split(';')[0]!.replace(/^aifudogs_admin=/, '')
    await expect(running!.sessions.resolve(bearer)).resolves.toMatchObject({
      principalId: 'u.integration.user',
      roles: ['viewer'],
      scope: { orgId: 'acme' },
    })

    // A second redemption of the same token is refused.
    const replay = await fetch(`${base}/admin/api/admin/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: payload.token }),
    })
    expect(replay.status).toBe(401)
  })

  it('slides the session cookie with the session store', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const response = await fetch(`${base}/admin/api/admin/session`, { headers: { cookie: jar.cookieHeader } })
    expect(response.status).toBe(200)
    // The store slides an active session forward; a cookie that did not
    // follow would expire under a long-running task.
    const renewed = response.headers.getSetCookie().find(value => value.startsWith('aifudogs_admin='))
    expect(renewed).toBeDefined()
    expect(renewed).toContain('Max-Age=')
    expect(renewed).not.toContain('Max-Age=0')

    // A refused request is not renewed: there is no session to slide.
    const refused = await fetch(`${base}/admin/api/admin/session`, { headers: { cookie: 'aifudogs_admin=sess_bogus' } })
    expect(refused.status).toBe(401)
    expect(refused.headers.getSetCookie()).toEqual([])
  })

  it('admits a same-origin mutation with the CSRF token, then signs out', async () => {
    const base = running!.base
    const jar = (await bootstrap(base)).jar!
    const headers = {
      'content-type': 'application/json',
      cookie: jar.cookieHeader,
      origin: base,
      'x-csrf-token': jar.csrf,
    }
    const created = await fetch(`${base}/admin/api/admin/org/departments`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'd-console', name: 'Console' }),
    })
    expect(created.status).toBe(200)

    const signedOut = await fetch(`${base}/admin/api/admin/session`, { method: 'DELETE', headers })
    expect(signedOut.status).toBe(204)
    expect(signedOut.headers.getSetCookie().some(value => value.includes('Max-Age=0'))).toBe(true)

    const after = await fetch(`${base}/admin/api/admin/session`, { headers: { cookie: jar.cookieHeader } })
    expect(after.status).toBe(401)
  })
})
