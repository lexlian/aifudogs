// SPDX-License-Identifier: Apache-2.0
/**
 * Admin-session helpers for the console E2E harness.
 *
 * The browser signs in through the real form; seeding happens over HTTP with
 * the same cookie session. `bootstrapAdmin` exchanges the loopback admin token
 * at POST /admin/api/admin/session and keeps the HttpOnly session cookie plus
 * the double-submit CSRF token the server minted alongside it. `admin` accepts
 * either that cookie pair or a raw bearer token, so a scenario can exercise
 * both transports without inventing a second auth path.
 */

import type { Stack } from './stack.ts'

/** The two cookies the control plane sets on a successful sign-in. */
export interface AdminSession {
  /** The `Cookie` request header value (session + CSRF). */
  readonly cookie: string
  /** The value to echo in `X-CSRF-Token` on every write. */
  readonly csrf: string
}

/** One admin-API response. */
export interface AdminResponse {
  readonly status: number
  readonly body: any
  readonly headers: Headers
}

/** The write options an admin call accepts. */
export interface AdminInit {
  readonly method?: string
  readonly body?: unknown
  readonly session?: AdminSession
  readonly token?: string
}

/** Resolve a spec-relative path to a full control-plane URL. */
function urlOf(stack: Stack, path: string): string {
  if (/^https?:\/\//.test(path)) return path
  const api = stack.controlApi.replace(/\/$/, '')
  const mount = api.endsWith('/admin/api') ? api : `${api}/admin/api`
  if (path === '/session') return `${mount}/admin/session`
  if (path.startsWith('/admin/')) return `${mount}${path}`
  throw new Error(`an admin path must start with /admin/ or be /session: ${path}`)
}

/** Read one name=value pair out of a Set-Cookie header. */
function pairOf(header: string): readonly [string, string] | undefined {
  const first = header.split(';', 1)[0] ?? ''
  const index = first.indexOf('=')
  if (index <= 0) return undefined
  return [first.slice(0, index), decodeURIComponent(first.slice(index + 1))] as const
}

/**
 * Exchange the loopback admin token for a real cookie session.
 * @throws {Error} when the server does not mint both cookies.
 */
export async function bootstrapAdmin(stack: Stack): Promise<AdminSession> {
  const response = await admin(stack, '/session', {
    method: 'POST',
    body: { token: stack.adminToken },
  })
  if (response.status !== 200) {
    throw new Error(`the bootstrap exchange failed: HTTP ${response.status} ${JSON.stringify(response.body)}`)
  }
  const cookies = new Map<string, string>()
  for (const header of response.headers.getSetCookie()) {
    const pair = pairOf(header)
    if (pair !== undefined) cookies.set(pair[0], pair[1])
  }
  const session = cookies.get('aifudogs_admin')
  const csrf = cookies.get('aifudogs_csrf')
  if (session === undefined || csrf === undefined) {
    throw new Error(`the bootstrap response did not set both cookies: ${JSON.stringify([...cookies.keys()])}`)
  }
  return {
    cookie: `aifudogs_admin=${encodeURIComponent(session)}; aifudogs_csrf=${encodeURIComponent(csrf)}`,
    csrf,
  }
}

/**
 * Call the control plane's admin API. Reads can use either transport; writes
 * with a cookie session carry the double-submit token, as the SPA does.
 *
 * @param stack - the running stack.
 * @param path - `/session` or a path relative to the `/admin/api` mount.
 * @param init - method, JSON body, cookie session or bearer token.
 */
export async function admin(
  stack: Stack,
  path: string,
  init: AdminInit = {},
): Promise<AdminResponse> {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers({ accept: 'application/json' })
  if (init.token !== undefined) {
    headers.set('authorization', `Bearer ${init.token}`)
  } else if (init.session !== undefined) {
    headers.set('cookie', init.session.cookie)
    if (method !== 'GET' && method !== 'HEAD') headers.set('x-csrf-token', init.session.csrf)
  }
  if (init.body !== undefined) headers.set('content-type', 'application/json')
  const response = await fetch(urlOf(stack, path), {
    method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const headersOut = response.headers
  const type = headersOut.get('content-type') ?? ''
  if (response.status === 204) return { status: response.status, body: undefined, headers: headersOut }
  let body: any
  if (type.includes('application/json')) {
    try {
      body = await response.json()
    } catch {
      body = undefined
    }
  } else {
    body = await response.text()
  }
  return { status: response.status, body, headers: headersOut }
}
