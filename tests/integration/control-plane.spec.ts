// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane, end to end.
 *
 * This is the integration test the plan's exit criteria demand: a real
 * control-plane listener, the admin API with RBAC on every route, and the
 * admin SSO round trip against a **live** IdP peer — the mock IdP here
 * speaks the real protocol over real HTTP, so the round trip exercises
 * discovery, authorize, the code exchange, and userinfo exactly as a hosted
 * IdP would.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createHash, randomUUID } from 'node:crypto'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import type { JWK } from 'jose'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context } from '@aifudogs/gateway-plugin'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument } from '@aifudogs/gateway-policy'
import {
  AdminOidcClient,
  ControlPlaneApi,
  ControlPlaneStore,
  InvoiceReconciler,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
  defineControlPlaneServer,
} from '@aifudogs/gateway-control'

const signer = createHmacSigner('integration-secret')

/** The policy: an org admin for acme, resolvable through the IdP. */
function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

/**
 * The mock IdP.
 *
 * A real protocol peer, not a stub: it serves discovery, a JWKS, an
 * authorize endpoint, a token endpoint, and a userinfo endpoint. The
 * `code_challenge` the browser carries is bound to the `code_verifier` the
 * token exchange presents.
 */
class MockIdp {
  readonly server: Server
  issuer: string
  private readonly privateKey: CryptoKey
  private readonly publicJwks: { keys: JWK[] }
  private readonly codes = new Map<string, { challenge: string; clientId: string; redirectUri: string; nonce: string }>()

  private constructor(server: Server, issuer: string, privateKey: CryptoKey, publicJwks: { keys: JWK[] }) {
    this.server = server
    this.issuer = issuer
    this.privateKey = privateKey
    this.publicJwks = publicJwks
  }

  static async start(): Promise<MockIdp> {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true })
    const jwk = await exportJWK(publicKey)
    const jwks = { keys: [{ ...jwk, kid: 'mock-kid', alg: 'EdDSA' }] }
    const idp = new MockIdp(
      await new Promise<Server>(resolve => {
        const server = createServer((req, res) => { void idp.handle(req, res) })
        server.listen(0, '127.0.0.1', () => resolve(server))
      }),
      '',
      privateKey,
      jwks,
    )
    const { port } = idp.server.address() as AddressInfo
    idp.issuer = `http://127.0.0.1:${port}`
    return idp
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer)
    const path = url.pathname
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const bodyOf = async (): Promise<Record<string, string>> => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
      const text = Buffer.concat(chunks).toString('utf8')
      return Object.fromEntries(new URLSearchParams(text))
    }

    if (req.method === 'GET' && path === '/.well-known/openid-configuration') {
      json(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        jwks_uri: `${this.issuer}/.well-known/jwks.json`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['EdDSA'],
        code_challenge_methods_supported: ['S256'],
      })
      return
    }
    if (req.method === 'GET' && path === '/.well-known/jwks.json') {
      json(200, this.publicJwks)
      return
    }
    if (req.method === 'GET' && path === '/authorize') {
      const clientId = url.searchParams.get('client_id') ?? ''
      const redirectUri = url.searchParams.get('redirect_uri') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const challenge = url.searchParams.get('code_challenge') ?? ''
      const nonce = url.searchParams.get('nonce') ?? ''
      if (clientId !== 'control-plane' || redirectUri.length === 0 || state.length === 0 || challenge.length === 0) {
        res.writeHead(400)
        res.end('bad authorize request')
        return
      }
      // The IdP binds the code to the challenge.
      this.codes.set(state, { challenge, clientId, redirectUri, nonce })
      const callback = new URL(redirectUri)
      callback.searchParams.set('code', `code_${state}`)
      callback.searchParams.set('state', state)
      res.writeHead(302, { location: callback.toString() })
      res.end()
      return
    }
    if (req.method === 'POST' && path === '/token') {
      const params = await bodyOf()
      const state = params.code?.replace(/^code_/, '') ?? ''
      const binding = this.codes.get(state)
      if (binding === undefined) {
        json(400, { error: 'invalid_grant' })
        return
      }
      // A real IdP compares the token request's redirect_uri with the one the
      // authorization request carried.
      if ((params.redirect_uri ?? '') !== binding.redirectUri) {
        json(400, { error: 'invalid_grant', error_description: 'Incorrect redirect_uri' })
        return
      }
      const verifier = params.code_verifier ?? ''
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      if (challenge !== binding.challenge) {
        json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' })
        return
      }
      // The ID token echoes the nonce, so the client's check is exercised.
      const idToken = await new SignJWT({ nonce: binding.nonce })
        .setProtectedHeader({ alg: 'EdDSA', kid: 'mock-kid' })
        .setIssuer(this.issuer)
        .setAudience('control-plane')
        .setSubject('admin')
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(this.privateKey)
      json(200, {
        access_token: `access_${state}`,
        id_token: idToken,
        token_type: 'Bearer',
        expires_in: 300,
      })
      return
    }
    if (req.method === 'GET' && path === '/userinfo') {
      const authorization = req.headers.authorization ?? ''
      if (!authorization.startsWith('Bearer access_')) {
        json(401, { error: 'invalid_token' })
        return
      }
      json(200, {
        sub: 'admin',
        org: 'acme',
        name: 'The Admin',
        email: 'admin@acme.example',
      })
      return
    }
    json(404, { error: 'not_found' })
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => this.server.close(error => (error ? reject(error) : resolve())))
  }
}

let idp: MockIdp
let control: { base: string; dispose(): Promise<void> }

/** A request helper. */
async function jsonRequest(base: string, path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
  })
  const text = await response.text()
  let body: unknown
  try {
    body = text.length === 0 ? undefined : JSON.parse(text)
  } catch {
    body = text
  }
  return { status: response.status, body }
}

beforeAll(async () => {
  idp = await MockIdp.start()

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
  const audit = new SqliteAdminAudit(database)
  const bundle = compilePolicyBundle(1, document(), signer)
  const policy = await PolicyEvaluator.create(bundle, { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store,
    audit,
    policy,
    reconciler: new InvoiceReconciler(database, { usage: store, audit }),
    authenticate: async (headers) => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  const oidc = new AdminOidcClient({
    issuerUrl: idp.issuer,
    clientId: 'control-plane',
    clientSecret: 'secret',
    redirectUri: `${base}/admin/oidc/callback`,
    allowHttp: true,
    mapping: { principalId: 'sub', orgId: 'org' },
  })

  const serverFiber = ctx.plugin(defineControlPlaneServer({
    api,
    oidc,
    sessions,
    afterLoginRedirect: '/admin/org',
  }))
  await serverFiber

  control = {
    base,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
      await idp.close()
    },
  }
})

afterAll(async () => {
  await control?.dispose()
})

/** Complete the IdP round trip and return the minted session token. */
async function signIn(): Promise<string> {
  const begin = await jsonRequest(control.base, '/admin/oidc/begin', { method: 'POST' })
  expect(begin.status).toBe(200)
  const url = (begin.body as { url: string }).url
  const authorize = await fetch(url, { redirect: 'manual' })
  expect(authorize.status).toBe(302)
  const callback = authorize.headers.get('location')!
  expect(callback).toContain('code=code_')
  const callbackPath = new URL(callback).pathname + new URL(callback).search
  const signedIn = await jsonRequest(control.base, callbackPath)
  expect(signedIn.status).toBe(200)
  const token = (signedIn.body as { token: string }).token
  expect(token).toMatch(/^sess_/)
  return token
}

describe('the control plane, end to end', () => {
  it('refuses the admin API without a session', async () => {
    const response = await jsonRequest(control.base, '/admin/api/admin/org')
    expect(response.status).toBe(401)
  })

  it('completes the SSO round trip and drives the admin API', async () => {
    // 1–3. The browser follows the authorization URL to the IdP and back.
    const token = await signIn()

    // 4. The session token drives the admin API.
    const org = await jsonRequest(control.base, '/admin/api/admin/org', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(org.status).toBe(200)
    expect((org.body as { orgId: string }).orgId).toBe('acme')

    // 5. Create a department, and see it in the tree.
    const created = await jsonRequest(control.base, '/admin/api/admin/org/departments', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: `dept_${randomUUID().slice(0, 8)}`, name: 'Engineering' }),
    })
    expect(created.status).toBe(200)
    const tree = await jsonRequest(control.base, '/admin/api/admin/org', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect((tree.body as { departments: unknown[] }).departments.length).toBeGreaterThan(0)

    // 6. The delegated-admin action was audited, actor and target.
    const audit = await jsonRequest(control.base, '/admin/api/admin/audit', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ limit: 20 }),
    })
    const entries = (audit.body as { entries: Array<{ actor: string; action: string; outcome: string }> }).entries
    expect(entries.some(entry => entry.actor === 'admin' && entry.action === 'org:write:department' && entry.outcome === 'allow')).toBe(true)
  })

  it('runs an invoice reconciliation over the live admin route', async () => {
    const token = await signIn()
    const run = await jsonRequest(control.base, '/admin/api/admin/chargeback/reconciliations', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        period: '2026-10',
        invoice: [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 0 }],
      }),
    })
    expect(run.status).toBe(200)
    expect(run.body).toMatchObject({
      outcome: 'reconciled',
      period: '2026-10',
      runs: 1,
      freeze: { frozen: false },
    })

    const read = await jsonRequest(control.base, '/admin/api/admin/chargeback/reconciliations/2026-10', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ latest: { period: '2026-10' }, freeze: { frozen: false } })

    // The run is in the admin trail with the session's actor and the period.
    const audit = await jsonRequest(control.base, '/admin/api/admin/audit', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ actor: 'admin', limit: 50 }),
    })
    const entries = (audit.body as { entries: Array<{ actor: string; action: string; target: string }> }).entries
    expect(entries.some(entry =>
      entry.actor === 'admin' && entry.action === 'reconcile.run' && entry.target === '2026-10')).toBe(true)
  })

  it('refuses a callback with a stale state', async () => {
    const response = await jsonRequest(control.base, '/admin/oidc/callback?state=stale&code=x')
    expect(response.status).toBe(401)
  })
})
