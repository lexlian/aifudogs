// SPDX-License-Identifier: Apache-2.0
/**
 * The Anthropic Messages error envelope's status → type table.
 *
 * The mapping is data, not control flow: it belongs beside the other wire
 * shapes in core, so the HTTP layer only picks the status and reads the type.
 * The envelope itself stays in the transport (`sendAnthropicError`), because
 * writing a response is transport work.
 */

/** The type an Anthropic error envelope carries when no status maps. */
export const ANTHROPIC_ERROR_TYPE_DEFAULT = 'api_error'

/**
 * HTTP status → Anthropic error `type` (Messages API).
 *
 * A status that is not listed renders as {@link ANTHROPIC_ERROR_TYPE_DEFAULT}:
 * that is the API's generic fallback, not an omission. The table is frozen so
 * a consumer cannot grow the wire contract at runtime.
 */
export const ANTHROPIC_ERROR_TYPE: Readonly<Record<number, string>> = Object.freeze({
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  409: 'conflict_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  504: 'timeout_error',
  529: 'overloaded_error',
})

/**
 * Read the Anthropic error type for a status.
 * @param status - the HTTP status the gateway will send.
 * @returns the envelope type, or the documented default.
 */
export function anthropicErrorType(status: number): string {
  return ANTHROPIC_ERROR_TYPE[status] ?? ANTHROPIC_ERROR_TYPE_DEFAULT
}
