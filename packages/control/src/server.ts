// SPDX-License-Identifier: Apache-2.0
/**
 * The control plane's HTTP server (decision D16).
 *
 * The control plane runs on its **own** listener, not inside the data
 * plane. A separate listener is a separate failure domain: the data plane
 * keeps serving while the control plane is upgraded, and the console moves
 * behind the control plane without coupling the two planes' availability.
 *
 * The server is a Cordis plugin, like the data plane's — it injects
 * `webServer`, registers its routes through an effect, and unwinds them on
 * unload.
 *
 * The `/admin/*` prefix is the API; the OIDC endpoints under it handle the
 * admin sign-in and mint the session the API authenticates with.
 */

import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { URL } from 'node:url'
import type { Context } from '@aifudogs/gateway-plugin'
import type { FederatedClaims } from '@aifudogs/gateway-identity'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import type { ControlPlaneApi } from './api.ts'
import type { ApiRequest } from './api.ts'
import { AdminOidcClient } from './oidc.ts'
import type { AuthorizationRedirect } from './oidc.ts'
import type { AdminSession, SessionStore } from './session.ts'
import type { ConfigBundle } from '@aifudogs/gateway-plugin'
import type { GatewayConfigBundle } from '@aifudogs/gateway-audit'

/**
 * The outcome of the loopback bootstrap exchange.
 *
 * `session` is a stored one-time token the callback already redeemed; `claims`
 * is a credential the listener owns and still has to mint.
 */
export type BootstrapGrant =
  | { readonly kind: 'claims'; readonly claims: FederatedClaims }
  | { readonly kind: 'session'; readonly session: AdminSession }

/** The options the server is built with. */
export interface ControlPlaneServerOptions {
  /** The API. */
  readonly api: ControlPlaneApi
  /** The admin SSO client, when SSO is configured. */
  readonly oidc?: AdminOidcClient
  /** The session store the OIDC flow mints sessions into. */
  readonly sessions?: SessionStore
  /** The OIDC callback's redirect target, once the session is minted. */
  readonly afterLoginRedirect?: string
  /**
   * Maps the IdP's claims onto the principal chain the session carries.
   *
   * SCIM provisioning is the authorization source when a directory exists
   * : a provisioned user with an incomplete mapping returns
   * `undefined`, which the callback reports as a failed sign-in. Absent means
   * the IdP's own mapping is used unchanged.
   */
  readonly resolveChain?: (claims: FederatedClaims) => Promise<FederatedClaims | undefined>
  /**
   * Policy-bundle distribution (D37).
   *
   * The stream is SSE: one connection per data plane, pushed on every
   * generation, with a heartbeat so a proxy does not close an idle stream.
   */
  readonly distribution?: {
    /** The current bundle, sent on connect. */
    readonly bundle: () => ConfigBundle | undefined
    /** Subscribe to new bundles; returns the unsubscribe function. */
    readonly subscribe: (listener: (bundle: ConfigBundle) => void) => () => void
    /** Authorize the caller for `policy:read`. */
    readonly authorize: (headers: IncomingHttpHeaders) => Promise<'ok' | 'unauthorized' | 'forbidden'>
  }
  /**
   * Signed registry-bundle distribution.
   *
   * The composition shares the publisher's current snapshot and subscription
   * with this port. Authorization is performed before opening the stream; the
   * bundle-fetch route itself is authorized by `ControlPlaneApi`.
   */
  readonly registryDistribution?: {
    /** The current signed bundle, sent immediately when present. */
    readonly bundle: () => unknown | undefined
    /** Subscribe to complete signed bundles; returns the unsubscribe function. */
    readonly subscribe: (listener: (bundle: unknown) => void) => () => void
    /** Authorize the bearer distribution client. */
    readonly authorize: (headers: IncomingHttpHeaders) => Promise<'ok' | 'unauthorized' | 'forbidden'>
  }
  /**
   * One signed `GatewayConfigBundle` channel for every data plane.
   *
   * The composition root injects the single `onBundleChanged()` producer here;
   * activation and rollback publish through it and nowhere else. The stream
   * mirrors the policy/registry streams: bearer authorization, one `bundle`
   * event per publish, `x-accel-buffering: no`, a 15 s heartbeat and
   * unsubscribe on close. Absent means no stream route is registered.
   */
  readonly gatewayBundleDistribution?: {
    /** The current signed bundle, sent immediately when present. */
    readonly bundle: () => GatewayConfigBundle | undefined
    /** Subscribe to new bundles; returns the unsubscribe function. */
    readonly subscribe: (listener: (bundle: GatewayConfigBundle) => void) => () => void
    /** Authorize the bearer distribution client for `policy:read`. */
    readonly authorize: (headers: IncomingHttpHeaders) => Promise<'ok' | 'unauthorized' | 'forbidden'>
  }
  /**
   * The browser console's build directory (D22, D-C10-6).
   *
   * The deployment supplies it (`console.directory`, or `AIFUDOGS_CONSOLE_DIR`);
   * the composition root points it at `console-app/dist`. A missing build is a
   * 503 naming `pnpm run build:console`, never a blank page.
   */
  readonly console?: {
    /** The directory holding index.html and assets/. */
    readonly directory?: string
  }
  /**
   * Exchange a loopback bootstrap token or console credential for a session (D23).
   *
   * Return the caller's claims when the token is valid *and* this listener is
   * allowed to bootstrap; return `undefined` otherwise. `principal` is the
   * account named on the form, so a stored per-principal credential can be
   * verified; omitting it keeps the admin-token and one-time-token paths. The
   * callback lives in the CLI so the server does not learn the admin token.
   *
   * A stored one-time token is returned as a `session` grant: the callback has
   * already redeemed it atomically, so subject revocation either removed the
   * token before the exchange or removes the minted session after it. A
   * `claims` grant is for a credential the listener itself owns (the admin
   * token, a local console pair), which mints a fresh session.
   */
  readonly bootstrap?: (token: string, principal?: string) => Promise<BootstrapGrant | undefined>
  /** Force the Secure cookie attribute; defaults to the request's transport. */
  readonly secureCookies?: boolean
  /**
   * The control-plane event stream.
   *
   * This is the console's equivalent of the data-plane `/admin/api/events`:
   * the same cookie authenticates it, and it carries control-plane changes
   * (a policy bundle, a key, a budget) rather than request counters. The
   * event id is monotonic per process; a reconnect refetches, because there is
   * no durable replay log.
   */
  readonly events?: {
    /** Authorize the caller. The stream is not a public endpoint. */
    readonly authorize: (headers: Record<string, string | readonly string[] | undefined>) => Promise<boolean>
    /** Subscribe to outgoing events; returns the unsubscribe function. */
    readonly subscribe: (listener: (event: { readonly id: number; readonly type: string; readonly data: string }) => void) => () => void
  }
}

/** Read a request body, capped. */
async function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > maxBytes) throw new Error('the request body is too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('the request body is not valid JSON')
  }
}

/** Send a JSON response. */
function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  // A 204 has no body by definition; writing one makes some SCIM clients
  // treat a successful delete as a protocol error.
  res.end(status === 204 ? undefined : JSON.stringify(body))
}

/** A request's path. */
function pathOf(req: IncomingMessage): string {
  const url = new URL(req.url ?? '/', 'http://localhost')
  return url.pathname
}

/** The session cookie. HttpOnly: the SPA never reads it. */
const SESSION_COOKIE = 'aifudogs_admin'
/** The double-submit CSRF cookie. Readable by the SPA by design. */
const CSRF_COOKIE = 'aifudogs_csrf'

/** Read one cookie from a request. */
function cookieOf(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return undefined
}

/** Whether the request is a secure transport. */
function isSecure(req: IncomingMessage, forced?: boolean): boolean {
  if (forced !== undefined) return forced
  if ((req.socket as { encrypted?: boolean }).encrypted === true) return true
  return req.headers['x-forwarded-proto'] === 'https'
}

/** A Set-Cookie value for the session. */
function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

/** A Set-Cookie value for the double-submit token. */
function csrfCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

/** A Set-Cookie value that clears a cookie. */
function clearCookie(name: string, secure: boolean): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`
}

/** Send a JSON response with extra headers. */
function sendJsonWith(res: ServerResponse, status: number, body: unknown, headers: Record<string, string | readonly string[]>): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

/**
 * The default console build directory.
 *
 * The deployment names it (`AIFUDOGS_CONSOLE_DIR`, or `console.directory` on
 * the options); `cli` — the composition root — points it at
 * `console-app/dist`. This package deliberately carries no workspace-relative
 * default: a library must not hard-code a sibling package's layout (D-C10-6).
 * @returns the configured directory, or `undefined`.
 */
function defaultConsoleDirectory(): string | undefined {
  return process.env.AIFUDOGS_CONSOLE_DIR
}

/** The content type of a console asset. */
function contentTypeOf(file: string): string {
  switch (extname(file)) {
    case '.html': return 'text/html; charset=utf-8'
    case '.js': return 'text/javascript; charset=utf-8'
    case '.css': return 'text/css; charset=utf-8'
    case '.json': return 'application/json; charset=utf-8'
    case '.svg': return 'image/svg+xml'
    case '.png': return 'image/png'
    case '.ico': return 'image/x-icon'
    case '.woff2': return 'font/woff2'
    case '.map': return 'application/json; charset=utf-8'
    default: return 'application/octet-stream'
  }
}

/** The mount point the API's route table is relative to. */
const API_MOUNT = '/admin/api'

/**
 * Define the control plane's HTTP server as a Cordis plugin.
 * @param options - the server's configuration.
 * @returns the plugin.
 */
export function defineControlPlaneServer(options: ControlPlaneServerOptions) {
  return {
    name: 'aifudogs-control-plane',
    inject: ['webServer'],
    apply(ctx: Context): void {
      const server = (ctx as unknown as { webServer: WebServer }).webServer
      const api = options.api
      const oidc = options.oidc
      const sessions = options.sessions
      const consoleDirectory = options.console?.directory ?? defaultConsoleDirectory()

      /** The pending OIDC flows, keyed by their state. */
      const pending = new Map<string, AuthorizationRedirect>()

      /**
       * Mint the two cookies a browser session needs.
       *
       * The session cookie is HttpOnly; the CSRF cookie is deliberately
       * readable, because the SPA must echo it in `X-CSRF-Token`. The token is
       * random per sign-in and is not the session token.
       */
      const cookiesFor = (sessionToken: string, expiresAt: number, secure: boolean): string[] => {
        const maxAge = Math.max(1, Math.floor((expiresAt - Date.now()) / 1000))
        const csrf = randomBytes(32).toString('base64url')
        return [sessionCookie(sessionToken, maxAge, secure), csrfCookie(csrf, maxAge, secure)]
      }

      const handleBootstrap = async (req: IncomingMessage, res: ServerResponse, secure: boolean): Promise<void> => {
        if (sessions === undefined || options.bootstrap === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'the loopback bootstrap exchange is not enabled' } })
          return
        }
        let body: unknown
        try {
          body = await readBody(req)
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'the body is unreadable' } })
          return
        }
        const token = typeof (body as { token?: unknown } | undefined)?.token === 'string'
          ? (body as { token: string }).token
          : ''
        const named = (body as { principal?: unknown } | undefined)?.principal
        const principal = typeof named === 'string' && named.trim().length > 0 ? named.trim() : undefined
        const grant = token.length === 0 ? undefined : await options.bootstrap(token, principal)
        if (grant === undefined) {
          sendJson(res, 401, { error: { code: 'invalid_bootstrap_token', message: 'the bootstrap token is invalid, or this listener is not loopback-bound' } })
          return
        }
        if (grant.kind === 'session') {
          // The one-time token was consumed and its session minted in one
          // transaction; a concurrent revocation cannot leave a fresh session
          // behind. The callback checked any named principal while redeeming.
          sendJsonWith(res, 200, { expiresAt: grant.session.expiresAt }, { 'set-cookie': cookiesFor(grant.session.token, grant.session.expiresAt, secure) })
          return
        }
        const claims = grant.claims
        // An operator may name the principal they expect. The token already
        // carries the authority; the name is a check, not a second credential.
        const expected = (body as { principal?: unknown } | undefined)?.principal
        if (typeof expected === 'string' && expected.trim().length > 0 && expected.trim() !== claims.principalId) {
          sendJson(res, 401, { error: { code: 'principal_mismatch', message: 'the token does not belong to that principal' } })
          return
        }
        const session = await sessions.create(claims)
        sendJsonWith(res, 200, { expiresAt: session.expiresAt }, { 'set-cookie': cookiesFor(session.token, session.expiresAt, secure) })
      }

      const handleSignOut = async (req: IncomingMessage, res: ServerResponse, secure: boolean): Promise<void> => {
        const token = cookieOf(req.headers.cookie, SESSION_COOKIE)
        if (token !== undefined && sessions !== undefined) await sessions.revoke(token)
        res.writeHead(204, {
          'set-cookie': [clearCookie(SESSION_COOKIE, secure), clearCookie(CSRF_COOKIE, secure)],
        })
        res.end()
      }

      const handleAdmin = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
          sendJson(res, 405, { error: { code: 'method_not_allowed', message: method } })
          return
        }
        const path = pathOf(req)
        const secure = isSecure(req, options.secureCookies)

        // D-scim-surface: the directory connector moved to `/scim/*`. The old
        // admin-mounted surface answers 410 so a stale integration fails
        // loudly instead of silently provisioning nothing.
        if (path === `${API_MOUNT}/admin/scim` || path.startsWith(`${API_MOUNT}/admin/scim/`)) {
          sendJson(res, 410, {
            error: { code: 'gone', message: 'SCIM moved to /scim; configure the provisioning token' },
          })
          return
        }

        if (method === 'POST' && path === `${API_MOUNT}/admin/session`) {
          await handleBootstrap(req, res, secure)
          return
        }
        if (method === 'DELETE' && path === `${API_MOUNT}/admin/session`) {
          await handleSignOut(req, res, secure)
          return
        }

        let body: unknown
        try {
          body = await readBody(req)
        } catch (error) {
          sendJson(res, 400, { error: { code: 'invalid_request', message: error instanceof Error ? error.message : 'the body is unreadable' } })
          return
        }

        const headers = headersOf(req.headers)
        const sessionToken = cookieOf(req.headers.cookie, SESSION_COOKIE)
        const cookieAuthenticated = sessionToken !== undefined && headers.authorization === undefined
        if (cookieAuthenticated) {
          // The API's authenticator takes a bearer credential; the cookie is
          // an alternative transport for the same server-side session.
          headers.authorization = `Bearer ${sessionToken}`
        }

        // A cookie-authenticated mutation is a browser request: require the
        // Origin allowlist and the double-submit token. A bearer call (CLI,
        // SDK, data plane) is not a browser and carries neither.
        if (cookieAuthenticated && method !== 'GET') {
          const origin = req.headers.origin
          if (origin !== undefined) {
            let sameOrigin = false
            try { sameOrigin = new URL(origin).host === req.headers.host } catch { sameOrigin = false }
            if (!sameOrigin) {
              sendJson(res, 403, { error: { code: 'forbidden_origin', message: 'the request origin is not this control plane' } })
              return
            }
          }
          const csrf = cookieOf(req.headers.cookie, CSRF_COOKIE)
          if (csrf === undefined || req.headers['x-csrf-token'] !== csrf) {
            sendJson(res, 403, { error: { code: 'csrf_failed', message: 'the X-CSRF-Token header does not match the CSRF cookie' } })
            return
          }
        }

        if (method === 'GET' && path === `${API_MOUNT}/admin/events`) {
          await handleEvents(req, res, headers)
          return
        }

        const request: ApiRequest = {
          method,
          // The API's route table is relative to the mount point, so the
          // mount prefix is stripped before the router sees the path.
          path: path.startsWith(API_MOUNT) ? path.slice(API_MOUNT.length) : path,
          headers,
          body,
          // The route context carries the decoded query: a filtered read (the
          // cache advisor's model and prefix size) must not have to re-read the
          // raw URL, which the API does not hold.
          query: Object.fromEntries(new URL(req.url ?? '/', 'http://localhost').searchParams),
        }
        const response = await api.handle(request)
        // D23: the store slides an active session forward on every use;
        // the cookie must slide with it, or a long task loses its cookie while
        // the session is still alive. Only a request that authenticated by
        // cookie is renewed, and only when it was not refused.
        if (cookieAuthenticated && sessionToken !== undefined && sessions !== undefined && response.status < 400) {
          const renewed = await sessions.touch(sessionToken)
          if (renewed !== undefined) {
            const maxAge = Math.max(0, Math.round((renewed.expiresAt - Date.now()) / 1000))
            sendJsonWith(res, response.status, response.body, {
              'set-cookie': sessionCookie(sessionToken, maxAge, secure),
            })
            return
          }
        }
        sendJson(res, response.status, response.body)
      }

      const handleOidcBegin = async (_req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (oidc === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'admin SSO is not configured' } })
          return
        }
        const redirect = await oidc.begin()
        pending.set(redirect.state, redirect)
        // The state lives for five minutes; a stale begin() is a memory leak
        // otherwise.
        setTimeout(() => pending.delete(redirect.state), 5 * 60 * 1000).unref()
        sendJson(res, 200, { url: redirect.url.href })
      }

      /** Whether the sign-in card should offer SSO at all. */
      const handleOidcStatus = (req: IncomingMessage, res: ServerResponse): void => {
        if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
          sendJson(res, 405, { error: { code: 'method_not_allowed', message: req.method ?? 'GET' } })
          return
        }
        sendJson(res, 200, { configured: oidc !== undefined })
      }

      const handleOidcCallback = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (oidc === undefined || sessions === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'admin SSO is not configured' } })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const state = url.searchParams.get('state') ?? ''
        const redirect = pending.get(state)
        if (redirect === undefined) {
          sendJson(res, 401, { error: { code: 'invalid_state', message: 'the SSO state is unknown or stale' } })
          return
        }
        pending.delete(state)
        try {
          const idpClaims = await oidc.complete(url, redirect)
          if (idpClaims === undefined) {
            sendJson(res, 401, { error: { code: 'sign_in_failed', message: 'the IdP did not complete the sign-in' } })
            return
          }
          // A provisioned user resolves through the SCIM directory. An
          // incomplete mapping is a deny, reported as a failed sign-in rather
          // than a session with an empty chain.
          const claims = options.resolveChain === undefined
            ? idpClaims
            : await options.resolveChain(idpClaims)
          if (claims === undefined) {
            sendJson(res, 401, { error: { code: 'sign_in_failed', message: 'the provisioned identity has no organization' } })
            return
          }
          const session = await sessions.create(claims)
          const secure = isSecure(req, options.secureCookies)
          const cookies = cookiesFor(session.token, session.expiresAt, secure)
          const wantsHtml = (req.headers.accept ?? '').includes('text/html')
          if (wantsHtml && options.afterLoginRedirect !== undefined) {
            // A browser navigation completes the flow with a cookie and a
            // redirect. The JSON branch stays for a non-browser client.
            res.writeHead(302, { location: options.afterLoginRedirect, 'set-cookie': cookies })
            res.end()
            return
          }
          sendJsonWith(res, 200, {
            token: session.token,
            expiresAt: session.expiresAt,
            ...(options.afterLoginRedirect !== undefined ? { redirect: options.afterLoginRedirect } : {}),
          }, { 'set-cookie': cookies })
        } catch {
          sendJson(res, 401, { error: { code: 'sign_in_failed', message: 'the IdP did not complete the sign-in' } })
        }
      }

      const handlePolicyStream = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const distribution = options.distribution
        if (distribution === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'policy distribution is not configured' } })
          return
        }
        const verdict = await distribution.authorize(req.headers)
        if (verdict !== 'ok') {
          sendJson(res, verdict === 'unauthorized' ? 401 : 403, {
            error: { code: verdict, message: 'the request is not authorized' },
          })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          // The same rule as the data plane: a proxy must not buffer an event
          // stream.
          'x-accel-buffering': 'no',
        })
        const write = (event: string, data: string): void => {
          if (res.writableEnded || res.destroyed) return
          res.write(`event: ${event}\ndata: ${data}\n\n`)
        }
        const current = distribution.bundle()
        if (current !== undefined) write('bundle', JSON.stringify(current))
        const unsubscribe = distribution.subscribe(bundle => write('bundle', JSON.stringify(bundle)))
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
        }, 15_000)
        heartbeat.unref?.()
        const close = (): void => {
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.on('close', close)
        req.on('aborted', close)
        res.on('close', close)
        res.on('error', close)
      }

      const handleRegistryStream = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const distribution = options.registryDistribution
        if (distribution === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'registry distribution is not configured' } })
          return
        }
        const verdict = await distribution.authorize(req.headers)
        if (verdict !== 'ok') {
          sendJson(res, verdict === 'unauthorized' ? 401 : 403, {
            error: { code: verdict, message: 'the request is not authorized' },
          })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        const write = (bundle: unknown): void => {
          if (res.writableEnded || res.destroyed) return
          res.write(`event: bundle\ndata: ${JSON.stringify(bundle)}\n\n`)
        }
        const current = distribution.bundle()
        if (current !== undefined) write(current)
        const unsubscribe = distribution.subscribe(write)
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
        }, 15_000)
        heartbeat.unref?.()
        const close = (): void => {
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.on('close', close)
        req.on('aborted', close)
        res.on('close', close)
        res.on('error', close)
      }

      /**
       * The one bundle channel: `event: bundle`, unbuffered, with a
       * heartbeat and subscription cleanup. Reuses the policy stream's
       * authorization contract rather than inventing a second trust path.
       */
      const handleGatewayBundleStream = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const distribution = options.gatewayBundleDistribution
        if (distribution === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'gateway bundle distribution is not configured' } })
          return
        }
        const verdict = await distribution.authorize(req.headers)
        if (verdict !== 'ok') {
          sendJson(res, verdict === 'unauthorized' ? 401 : 403, {
            error: { code: verdict, message: 'the request is not authorized' },
          })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          // A proxy must not buffer an event stream.
          'x-accel-buffering': 'no',
        })
        const write = (bundle: GatewayConfigBundle): void => {
          if (res.writableEnded || res.destroyed) return
          res.write(`event: bundle\ndata: ${JSON.stringify(bundle)}\n\n`)
        }
        const current = distribution.bundle()
        if (current !== undefined) write(current)
        const unsubscribe = distribution.subscribe(write)
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
        }, 15_000)
        heartbeat.unref?.()
        const close = (): void => {
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.on('close', close)
        req.on('aborted', close)
        res.on('close', close)
        res.on('error', close)
      }

      const handleEvents = async (
        req: IncomingMessage,
        res: ServerResponse,
        headers: Record<string, string | readonly string[] | undefined>,
      ): Promise<void> => {
        const events = options.events
        if (events === undefined) {
          sendJson(res, 501, { error: { code: 'not_configured', message: 'the control-plane event stream is not enabled' } })
          return
        }
        if (!await events.authorize(headers)) {
          sendJson(res, 401, { error: { code: 'unauthenticated', message: 'the event stream needs a session' } })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff',
        })
        // The browser reconnects after three seconds; the stream is a
        // notification channel, so a missed event is recovered by a refetch.
        res.write('retry: 3000\n: connected\n\n')
        const write = (event: { readonly id: number; readonly type: string; readonly data: string }): void => {
          if (res.writableEnded || res.destroyed) return
          res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${event.data}\n\n`)
        }
        const unsubscribe = events.subscribe(write)
        const heartbeat = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
        }, 15_000)
        heartbeat.unref?.()
        const close = (): void => {
          clearInterval(heartbeat)
          unsubscribe()
        }
        req.on('close', close)
        req.on('aborted', close)
        res.on('close', close)
        res.on('error', close)
      }

      const handleConsole = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if (consoleDirectory === undefined) {
          sendJson(res, 503, {
            error: {
              code: 'console_not_configured',
              message: 'the console build is not configured; set AIFUDOGS_CONSOLE_DIR or run `pnpm run build:console`',
            },
          })
          return
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const raw = url.pathname === '/console' || url.pathname === '/console/'
          ? 'index.html'
          : url.pathname.slice('/console/'.length)
        let relative: string
        try {
          relative = decodeURIComponent(raw)
        } catch {
          sendJson(res, 400, { error: { code: 'invalid_request', message: 'the asset path is not valid percent-encoding' } })
          return
        }
        if (relative.includes('\0')) {
          sendJson(res, 404, { error: { code: 'not_found', message: 'no such console asset' } })
          return
        }

        const root = resolve(consoleDirectory)
        let file = resolve(root, relative)
        if (file !== root && !file.startsWith(`${root}${sep}`)) {
          sendJson(res, 404, { error: { code: 'not_found', message: 'no such console asset' } })
          return
        }
        let info = await stat(file).catch(() => undefined)
        if (info?.isDirectory() === true) {
          file = join(file, 'index.html')
          info = await stat(file).catch(() => undefined)
        }
        if (info === undefined) {
          // The SPA fallback: a route path (`/console/keys`) is the app's
          // `index.html`, not a file. An asset path with an extension is not.
          if (extname(relative) === '') {
            file = join(root, 'index.html')
            info = await stat(file).catch(() => undefined)
          }
        }
        if (info === undefined || !info.isFile()) {
          sendJson(res, 503, {
            error: {
              code: 'console_not_built',
              message: 'the console build is missing; run `pnpm run build:console`',
            },
          })
          return
        }

        const body = await readFile(file)
        const asset = relative.startsWith('assets/') || file.includes(`${sep}assets${sep}`)
        res.writeHead(200, {
          'content-type': contentTypeOf(file),
          'content-length': body.byteLength,
          'cache-control': asset ? 'public, max-age=31536000, immutable' : 'no-cache',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        })
        res.end(body)
      }

      /**
       * The SCIM surface (D-scim-surface).
       *
       * The API owns the protocol and the token check; the server only reads
       * the body and the query and writes the response. SCIM is deliberately
       * not routed through the admin session middleware: a directory
       * connector is a service credential, not a browser.
       */
      const handleScim = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const method = (req.method ?? 'GET').toUpperCase()
        if (method !== 'GET' && method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE') {
          sendJson(res, 405, { error: { code: 'method_not_allowed', message: method } })
          return
        }
        let body: unknown
        if (method !== 'GET' && method !== 'DELETE') {
          try {
            body = await readBody(req)
          } catch (error) {
            sendJson(res, 400, { error: { code: 'invalid_request', message: error instanceof Error ? error.message : 'the body is unreadable' } })
            return
          }
        }
        const url = new URL(req.url ?? '/', 'http://localhost')
        const response = await api.handleScim({
          method,
          path: url.pathname,
          headers: headersOf(req.headers),
          body,
          query: Object.fromEntries(url.searchParams),
        })
        sendJson(res, response.status, response.body)
      }

      ctx.effect(() => {
        const registered = [
          server.register({ kind: 'exact', path: '/admin/policy/stream', handler: (request, response) => { void handlePolicyStream(request, response) } }),
          server.register({ kind: 'exact', path: '/admin/registry/stream', handler: (request, response) => { void handleRegistryStream(request, response) } }),
          // The bundle channel is opt-in: no port means no route, so a control
          // plane that never publishes bundles exposes no misleading endpoint.
          ...(options.gatewayBundleDistribution === undefined ? [] : [
            server.register({ kind: 'exact', path: '/admin/gateway-bundle/stream', handler: (request, response) => { void handleGatewayBundleStream(request, response) } }),
          ]),
          server.register({ kind: 'prefix', path: '/admin/api', handler: (request, response) => { void handleAdmin(request, response) } }),
          server.register({ kind: 'prefix', path: '/scim', handler: (request, response) => { void handleScim(request, response) } }),
          server.register({ kind: 'exact', path: '/admin/oidc/begin', handler: (request, response) => { void handleOidcBegin(request, response) } }),
          server.register({ kind: 'exact', path: '/admin/oidc/status', handler: (request, response) => { handleOidcStatus(request, response) } }),
          server.register({ kind: 'exact', path: '/admin/oidc/callback', handler: (request, response) => { void handleOidcCallback(request, response) } }),
          server.register({ kind: 'prefix', path: '/console', handler: (request, response) => { void handleConsole(request, response) } }),
        ]
        return () => {
          for (const dispose of registered) dispose()
        }
      }, 'control-plane.routes')
    },
  }
}

/** Normalize Node's headers into the API's shape. */
function headersOf(headers: IncomingHttpHeaders): Record<string, string | readonly string[] | undefined> {
  const normalized: Record<string, string | readonly string[] | undefined> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) normalized[name] = value
  }
  return normalized
}
