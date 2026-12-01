// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's error taxonomy.
 *
 * Every failure that reaches a client is a structured body, never a stack
 * trace. The taxonomy is the contract the HTTP layer, the plugin runtime, and
 * the Tier 2 plugin contract all share: a plugin signals a failure by throwing
 * a `GatewayError`, and the runtime's failure policy decides what happens to
 * the request around it.
 *
 * There is one spine for that taxonomy — {@link ERROR_TAXONOMY}.
 * The HTTP status table and the routing fallback-class table are derived from
 * it, and the i18n error catalogue is checked against it. A code that appears
 * in one view but not the others now fails a narrow test instead of rendering a
 * raw `error.*` key or guessing a retry policy.
 */

/**
 * The failure class a code falls back to. The nine upstream classes mirror the
 * provider's `UpstreamFailureClass`; `none` marks a code that is not an upstream
 * failure at all. Kept as a closed string union in the core so the taxonomy can
 * name the class without importing the provider (the core has no runtime
 * dependencies).
 */
export type FailureClassKey =
  | 'rate-limited'
  | 'auth'
  | 'invalid'
  | 'server'
  | 'config'
  | 'local-loading'
  | 'transport'
  | 'timeout'
  | 'cancelled'
  | 'none'

/** One row of the failure taxonomy spine. */
export interface ErrorTaxonomyEntry {
  /** The HTTP status this failure maps to. */
  readonly status: number
  /** The i18n message key that renders this code. */
  readonly messageKey: `error.${string}`
  /** The upstream failure class to fall back to, or `none` for a non-upstream error. */
  readonly failureClass: FailureClassKey
}

/**
 * The single failure taxonomy spine.
 *
 * One row per failure code: its HTTP status, the i18n key that renders it, and
 * the upstream failure class it falls back to. Every other table is a view of
 * these rows, so the three cannot drift.
 */
export const ERROR_TAXONOMY = {
  invalid_request: { status: 400, messageKey: 'error.invalid_request', failureClass: 'invalid' },
  unauthorized: { status: 401, messageKey: 'error.unauthorized', failureClass: 'invalid' },
  forbidden: { status: 403, messageKey: 'error.forbidden', failureClass: 'invalid' },
  not_found: { status: 404, messageKey: 'error.not_found', failureClass: 'invalid' },
  rate_limited: { status: 429, messageKey: 'error.rate_limited', failureClass: 'rate-limited' },
  budget_exceeded: { status: 402, messageKey: 'error.budget_exceeded', failureClass: 'invalid' },
  upstream_error: { status: 502, messageKey: 'error.upstream_error', failureClass: 'server' },
  /**
   * A local model server is swapping, loading, or otherwise not ready. It is
   * distinct from a hosted 429: the retry behaviour is a short warm-up wait,
   */
  local_model_loading: { status: 503, messageKey: 'error.local_model_loading', failureClass: 'local-loading' },
  /**
   * The gateway could not decide whether to serve the request: an identity
   * provider or a policy engine it depends on is unreachable. Distinct from a
   * bad credential, which is `unauthorized` (D29).
   */
  unavailable: { status: 503, messageKey: 'error.unavailable', failureClass: 'invalid' },
  plugin_failure: { status: 500, messageKey: 'error.plugin_failure', failureClass: 'invalid' },
  internal: { status: 500, messageKey: 'error.internal', failureClass: 'invalid' },
} as const satisfies Record<string, ErrorTaxonomyEntry>

/** The closed set of failure classes the gateway reports. */
export type GatewayErrorCode = keyof typeof ERROR_TAXONOMY

/** The message keys that render error codes, all in the `error.*` namespace. */
export type ErrorMessageKey = (typeof ERROR_TAXONOMY)[GatewayErrorCode]['messageKey']

/** The failure classes the shipped error codes fall back to. */
export type ErrorFailureClass = (typeof ERROR_TAXONOMY)[GatewayErrorCode]['failureClass']

/** The HTTP status each failure class maps to, derived from {@link ERROR_TAXONOMY}. */
export const ERROR_STATUS: Record<GatewayErrorCode, number> = Object.fromEntries(
  (Object.keys(ERROR_TAXONOMY) as GatewayErrorCode[]).map((code) => [code, ERROR_TAXONOMY[code].status]),
) as Record<GatewayErrorCode, number>

/** A failure with a stable code, an HTTP status, and structured details. */
export class GatewayError extends Error {
  /**
   * The taxonomy spine, reachable through the existing public `GatewayError`
   * export so downstream packages need no new barrel entry.
   */
  static readonly taxonomy = ERROR_TAXONOMY

  /** The failure class. */
  readonly code: GatewayErrorCode
  /** The HTTP status this failure maps to. */
  readonly status: number
  /** Structured, machine-readable context. Never a stack trace. */
  readonly details: Record<string, unknown>

  constructor(code: GatewayErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'GatewayError'
    this.code = code
    this.status = ERROR_STATUS[code]
    this.details = details ?? {}
  }
}

/** The wire body every failure is rendered as. */
export interface ErrorBody {
  error: {
    code: GatewayErrorCode
    message: string
    details: Record<string, unknown>
  }
}

/**
 * Render any thrown value as the structured error body.
 *
 * A non-`GatewayError` throw is an internal fault: its message is reported,
 * but no stack and no internal detail cross the boundary.
 * @param error - the thrown value.
 * @returns the structured body.
 */
export function toErrorBody(error: unknown): ErrorBody {
  if (error instanceof GatewayError) {
    return { error: { code: error.code, message: error.message, details: error.details } }
  }
  return {
    error: {
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
      details: {},
    },
  }
}
