// SPDX-License-Identifier: Apache-2.0
/**
 * The one HTTP client for the control plane's admin API.
 *
 * Six modules used to carry their own `fetch` wrapper with its own timeout, its
 * own error body decoder and its own error type. The bodies differed by one
 * field — `budgets` dropped the `code` an operator needs to branch on
 * `version_conflict`, and `org` dropped the `details` — so a caller could only
 * learn the refusal it happened to ask for. This client decodes the body once:
 * `error.code`/`error.message`/`error.details` with the top-level fallbacks the
 * control plane also sends.
 *
 * The base URL is the plane prefix, not a route: callers pass
 * `…/admin/api/admin`, `…/admin/api` or `…/admin` and then a path. Each caller
 * keeps its own timeout (2 s for a probe, 10 s for a mutation) and its own
 * diagnostic formatter, so human and `--json` output stay byte-identical.
 */

/** The HTTP methods the admin routes use. */
export type AdminHttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE'

/** One admin-API failure, with everything the body carried. */
export class AdminApiError extends Error {
  /** The HTTP status the plane answered with. */
  readonly status: number
  /** The refusal code, when the body carried one. */
  readonly code: string | undefined
  /** The structured refusal details, when the body carried them. */
  readonly details: Record<string, unknown>
  /** The HTTP method of the refused call. */
  readonly method: AdminHttpMethod
  /** The path of the refused call, under the client's base URL. */
  readonly path: string

  constructor(
    status: number,
    code: string | undefined,
    message: string,
    details: Record<string, unknown> = {},
    method: AdminHttpMethod = 'GET',
    path = '',
  ) {
    super(message)
    this.name = 'AdminApiError'
    this.status = status
    this.code = code
    this.details = details
    this.method = method
    this.path = path
  }
}

/**
 * Whether the plane predates the route a call asked for.
 *
 * A build without the bundle API answers `404` (no such route) or `501` (a
 * route the deployment did not compose). Both mean the plane cannot answer —
 * never that the caller is wrong — so a command with a documented fallback
 * takes it, and a probe reports the plane as unable to publish. An
 * authentication refusal or a `5xx` is not absence: the plane is there.
 * @param error - the failure a call threw.
 * @returns true when the status says the route is not served here.
 */
export function routeAbsent(error: unknown): boolean {
  return error instanceof AdminApiError && (error.status === 404 || error.status === 501)
}

/** What a client needs: the prefix, the credential and a bound. */
export interface AdminClientOptions {
  /** The plane prefix, without a trailing slash (`…/admin/api/admin`). */
  readonly baseUrl: string
  /** The bearer token; an empty or absent token sends no header. */
  readonly token?: string | undefined
  /** Bound every call; a probe passes 2 s, a mutation 10 s. */
  readonly timeoutMs: number
  /** Injected fetch, for tests. */
  readonly fetch?: typeof fetch | undefined
}

/** One client bound to a plane prefix. */
export interface AdminClient {
  /** The normalized prefix, without a trailing slash. */
  readonly baseUrl: string
  /**
   * Call one route.
   * @param method - the HTTP method.
   * @param path - the route under the prefix, starting with `/`.
   * @param body - the JSON body, when the call has one.
   * @returns the parsed body, or `undefined` for a 204.
   * @throws {AdminApiError} when the plane refuses the call.
   */
  call<T = unknown>(method: AdminHttpMethod, path: string, body?: unknown): Promise<T>
}

/** The error body the control plane sends, with its top-level fallbacks. */
interface ErrorBody {
  readonly error?: {
    readonly code?: string
    readonly message?: string
    readonly details?: Record<string, unknown>
  }
  readonly code?: string
  readonly message?: string
}

/** Create a client bound to one control-plane prefix. */
export function createAdminClient(options: AdminClientOptions): AdminClient {
  const doFetch = options.fetch ?? fetch
  const baseUrl = options.baseUrl.replace(/\/$/, '')
  return {
    baseUrl,
    async call<T = unknown>(method: AdminHttpMethod, path: string, body?: unknown): Promise<T> {
      const headers: Record<string, string> = { accept: 'application/json' }
      if (options.token !== undefined && options.token.length > 0) {
        headers.authorization = `Bearer ${options.token}`
      }
      if (body !== undefined) headers['content-type'] = 'application/json'
      const response = await doFetch(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(options.timeoutMs),
      })
      if (!response.ok) {
        let code: string | undefined
        let message: string | undefined
        let details: Record<string, unknown> = {}
        try {
          const parsed = await response.json() as ErrorBody
          code = parsed.error?.code ?? parsed.code
          message = parsed.error?.message ?? parsed.message
          details = parsed.error?.details ?? {}
        } catch {
          // A non-JSON error body is not worth a second failure: the status is
          // still the refusal, and the message becomes `HTTP <status>`.
        }
        throw new AdminApiError(
          response.status,
          code,
          message ?? `HTTP ${response.status}`,
          details,
          method,
          path,
        )
      }
      if (response.status === 204) return undefined as T
      return await response.json() as T
    },
  }
}
