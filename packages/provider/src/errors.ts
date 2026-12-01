// SPDX-License-Identifier: Apache-2.0
/**
 * Upstream failure classification.
 *
 * The provider adapter owns the wire facts (status, body, transport error);
 * the routing layer owns the policy (retry, failover, give up). This module is
 * the boundary between them: one stable classification per upstream failure,
 * with the local model server's warm-up distinguished from a hosted rate limit
 *  because the two demand different waits.
 *
 * A failure class is one row of {@link FAILURE_ROWS}. The row carries the
 * action (routing's policy), the client-visible code and message (the wire
 * facts), the retry policy, and the codes that fall back to it when an error
 * arrives without `details.class`. `upstreamError` reads the code and message
 * from the row; routing reads the action and retry policy from the same row, so
 * the table is the only place a class is described.
 *
 * ## Preserved behaviour
 *
 * The code→class fallback is exactly today's `classFromCode`: `rate_limited`
 * → `rate-limited`, `local_model_loading` → `local-loading`, `upstream_error`
 * → `server`, and every other code → `invalid`. The client-visible error
 * details keep their existing keys (`class`, `status`, `providerStatus`,
 * `detail`, `providerDetail`, `retryAfterMs`, `requestId`).
 *
 * ## Missing credentials fail closed (resolved)
 *
 * An unresolved provider credential is stamped `class: 'config'` by
 * `credentials.ts`, whose `config` failure row has `action: 'give-up'` — it
 * does not fall through `upstream_error → server` into a failover. An
 * *unclassified* `upstream_error` still falls back to `server` (failover);
 * that reverse mapping is unchanged. The `config` row and its regression
 * test landed together.
 */

import type { GatewayErrorCode } from '@aifudogs/gateway-core'
import { GatewayError } from '@aifudogs/gateway-core'

/** The stable classes of upstream failure. */
export type UpstreamFailureClass =
  /** The provider asked the caller to slow down (HTTP 429). */
  | 'rate-limited'
  /** The credential was rejected (HTTP 401/403). */
  | 'auth'
  /** The request itself was wrong (HTTP 400/404/422). */
  | 'invalid'
  /** A provider-side fault (HTTP 5xx other than a local warm-up). */
  | 'server'
  /**
   * The gateway's own configuration is incomplete — an unresolved credential
   * reference, for example. Operator action is required, so the class gives up:
   * failing over would hide the missing setting and could reach a target that
   * shares the same fault.
   */
  | 'config'
  /** A local model server is loading, swapping, or warming up. */
  | 'local-loading'
  /** The connection failed before a response arrived. */
  | 'transport'
  /** The adapter's own timeout fired. */
  | 'timeout'
  /** The caller cancelled the request. */
  | 'cancelled'

/** What the gateway does about one failure class. */
export type UpstreamFailureAction = 'retry' | 'failover' | 'give-up'

/**
 * The retry policy a failure row carries.
 *
 * Structurally the harness's `NormalRetryPolicyConfig` (`@deepseek-ai/dsh-llm`):
 * the provider package does not depend on that package, and the routing layer
 * copies these values into the branded policy it resolves. Every retry row is
 * bounded (`mode: 'normal'`), so the mirror stays a single shape.
 */
export interface FailureRetryPolicy {
  /** Retry only the row's configured transient failure code. */
  readonly mode: 'normal'
  /** The stable failure codes eligible for this policy. */
  readonly retryableCodes: readonly string[]
  /** Retries after the first request. */
  readonly maxRetries: number
  /** Bounded exponential backoff with symmetric jitter. */
  readonly backoff: {
    readonly initialDelayMs: number
    readonly maxDelayMs: number
    readonly jitterRatio: number
  }
}

/** One row of the failure table: everything the gateway knows about a class. */
export interface FailureRow {
  /** What to do about the failure. */
  readonly action: UpstreamFailureAction
  /** The gateway error code the client sees. */
  readonly code: GatewayErrorCode
  /** The client-visible message, given the provider's status when one arrived. */
  readonly message: (status?: number) => string
  /** The retry policy; present exactly when `action` is `retry`. */
  readonly retry?: FailureRetryPolicy
  /**
   * What the failover executor does once a retry row's budget is spent and the
   * failure reaches it again. `failover` moves to the next candidate; absent
   * means the executor rethrows the failure.
   */
  readonly whenExhausted?: 'failover'
  /**
   * The codes that fall back to this row when a `GatewayError` arrives without
   * `details.class`. Every code in the taxonomy belongs to exactly one row, so
   * the reverse lookup built from the table is total and there is no second
   * chain of `if`s to keep in step.
   */
  readonly fallbackCodes: readonly GatewayErrorCode[]
}

/** `the upstream returned <status>`, or the bare failure without one. */
function upstreamMessage(status?: number): string {
  return status !== undefined ? `the upstream returned ${status}` : 'the upstream failed'
}

/** `the upstream rejected the request (<status>)`, or the bare rejection. */
function rejectedMessage(status?: number): string {
  return status !== undefined ? `the upstream rejected the request (${status})` : 'the upstream rejected the request'
}

/**
 * The failure table.
 *
 * - `rate-limited` → retry, honouring `Retry-After`.
 * - `auth` / `invalid` → give up; retrying a malformed request or a bad
 *   credential cannot succeed and only costs the client time.
 * - `server` / `transport` → fail over to another candidate.
 * - `config` → give up; an unresolved credential reference is an operator
 *   error, and failover would hide it while likely hitting the same setting.
 * - `local-loading` → retry on the warm-up path, never the provider-429 path
 * - `timeout` → retry; a cold model may answer the second time, and the retry
 *   executor rethrows once its budget is spent, so `whenExhausted` records that
 *   the failover executor then moves on.
 * - `cancelled` → give up; the client is gone.
 */
export const FAILURE_ROWS = {
  'rate-limited': {
    action: 'retry',
    code: 'rate_limited',
    message: upstreamMessage,
    retry: {
      mode: 'normal',
      retryableCodes: ['RATE_LIMIT'],
      maxRetries: 5,
      backoff: { initialDelayMs: 500, maxDelayMs: 30_000, jitterRatio: 0.1 },
    },
    fallbackCodes: ['rate_limited'],
  },
  auth: {
    action: 'give-up',
    code: 'upstream_error',
    message: upstreamMessage,
    fallbackCodes: [],
  },
  invalid: {
    action: 'give-up',
    code: 'invalid_request',
    message: rejectedMessage,
    fallbackCodes: [
      'invalid_request',
      'unauthorized',
      'forbidden',
      'not_found',
      'budget_exceeded',
      'unavailable',
      'plugin_failure',
      'internal',
    ],
  },
  server: {
    action: 'failover',
    code: 'upstream_error',
    message: upstreamMessage,
    fallbackCodes: ['upstream_error'],
  },
  config: {
    action: 'give-up',
    code: 'upstream_error',
    message: () => 'the gateway configuration is incomplete',
    fallbackCodes: [],
  },
  'local-loading': {
    action: 'retry',
    code: 'local_model_loading',
    // A local model swap is a warm-up, not a rate limit: a short, dense retry
    // loop gets the request answered as soon as the model is resident.
    message: () => 'the local model server is loading or swapping',
    retry: {
      mode: 'normal',
      retryableCodes: ['LOCAL_MODEL_LOADING'],
      maxRetries: 20,
      backoff: { initialDelayMs: 1_000, maxDelayMs: 5_000, jitterRatio: 0.2 },
    },
    fallbackCodes: ['local_model_loading'],
  },
  transport: {
    action: 'failover',
    code: 'upstream_error',
    message: () => 'the upstream is unreachable',
    fallbackCodes: [],
  },
  timeout: {
    action: 'retry',
    code: 'upstream_error',
    message: () => 'the upstream timed out',
    retry: {
      mode: 'normal',
      retryableCodes: ['TIMEOUT'],
      maxRetries: 2,
      backoff: { initialDelayMs: 250, maxDelayMs: 2_000, jitterRatio: 0.1 },
    },
    whenExhausted: 'failover',
    fallbackCodes: [],
  },
  cancelled: {
    action: 'give-up',
    code: 'upstream_error',
    message: upstreamMessage,
    fallbackCodes: [],
  },
} as const satisfies Record<UpstreamFailureClass, FailureRow>

/**
 * The one code → failure-class lookup, built once from {@link FAILURE_ROWS}.
 *
 * Every taxonomy code belongs to exactly one row's `fallbackCodes`, so the map
 * is total over the closed code union. `undefined` remains an honest answer for
 * a code no row claims: callers that must fail loudly (routing) wrap it, while
 * the streaming adapter uses the raw form and leaves an unearned class unset
 */
const CLASS_BY_ERROR_CODE = new Map<GatewayErrorCode, UpstreamFailureClass>()
for (const [name, row] of Object.entries(FAILURE_ROWS) as Array<[UpstreamFailureClass, FailureRow]>) {
  for (const code of row.fallbackCodes) {
    if (!CLASS_BY_ERROR_CODE.has(code)) CLASS_BY_ERROR_CODE.set(code, name)
  }
}

/**
 * The upstream failure class a gateway error code falls back to.
 * @param code - the gateway error code.
 * @returns the owning class, or `undefined` when no row claims the code.
 */
export function classifyErrorCode(code: GatewayErrorCode): UpstreamFailureClass | undefined {
  return CLASS_BY_ERROR_CODE.get(code)
}

/** The local-server body signatures that mean "still loading", not "broken". */
const LOCAL_LOADING = /model.*(?:load|swap|warm|initiali[sz]|not\s+(?:yet\s+)?ready)|loading.*model|hot.?swap|out of memory.*\(loading\)/i

/**
 * Classify a non-OK provider response.
 * @param status - the HTTP status.
 * @param detail - the response body, used only to recognise a local warm-up.
 * @returns the failure class.
 */
export function classifyUpstreamStatus(status: number, detail = ''): UpstreamFailureClass {
  if (status === 429) return 'rate-limited'
  if (status === 401 || status === 403) return 'auth'
  if (status === 408 || status === 504) return 'timeout'
  // A local server that is loading or swapping reports 503 with a
  // body naming the model. That is a warm-up, not a provider fault, and its
  // retry path must not consume the 429 backoff.
  if (status === 503 && LOCAL_LOADING.test(detail)) return 'local-loading'
  if (status >= 500) return 'server'
  return 'invalid'
}

/**
 * Classify a thrown transport error.
 * @param error - the thrown value.
 * @param callerCancelled - whether the caller's signal is already aborted.
 * @returns the failure class.
 */
export function classifyTransportError(error: unknown, callerCancelled = false): UpstreamFailureClass {
  if (callerCancelled) return 'cancelled'
  const name = error instanceof Error ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout'
  return 'transport'
}

/**
 * Parse a `Retry-After` header.
 *
 * Both forms the HTTP specification allows are accepted: delta-seconds and an
 * HTTP date. A malformed value is ignored rather than guessed.
 * @param value - the header value.
 * @returns the delay in milliseconds, or `undefined`.
 */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000
  const date = Date.parse(trimmed)
  if (Number.isNaN(date)) return undefined
  return Math.max(0, date - now)
}

/** The most provider detail an error carries, in characters. */
const MAX_DETAIL_LENGTH = 512

/**
 * Build the structured error for a failed upstream response.
 *
 * The row supplies both the gateway code and the message. A local warm-up gets
 * its own taxonomy code (`local_model_loading`) so the retry policy can see it
 * without re-reading the body. A provider 4xx is the **caller's**
 * mistake, not a gateway fault (D75): the `invalid` row maps to
 * `invalid_request` (400) rather than `upstream_error` (502). The provider's
 * own status and body survive under `providerStatus` and `providerDetail`;
 * `status` and `detail` keep their existing meaning because the routing
 * decision reads them.
 * @param cls - the failure class.
 * @param status - the HTTP status, when one arrived.
 * @param detail - the provider's body, truncated for diagnostics.
 * @param requestId - the gateway request id.
 * @param retryAfterMs - the provider-requested delay, when it sent one.
 * @returns the gateway error.
 */
export function upstreamError(
  cls: UpstreamFailureClass,
  status: number | undefined,
  detail: string,
  requestId?: string,
  retryAfterMs?: number,
): GatewayError {
  const row = FAILURE_ROWS[cls]
  const truncated = detail.length > 0 ? detail.slice(0, MAX_DETAIL_LENGTH) : undefined
  return new GatewayError(row.code, row.message(status), {
    ...(requestId !== undefined ? { requestId } : {}),
    class: cls,
    ...(status !== undefined ? { status, providerStatus: status } : {}),
    ...(truncated !== undefined ? { detail: truncated, providerDetail: truncated } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  })
}
