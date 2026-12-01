// SPDX-License-Identifier: Apache-2.0
/**
 * The HTTP transport primitives the routes share.
 *
 * Nothing here makes a policy decision: this module reads a body, renders a
 * response, and knows the gateway's route table. Admission, accounting and
 * streaming each live in their own module, so a reader of a route does not
 * have to hold the transport in their head as well.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { anthropicErrorType, GatewayError, toErrorBody } from '@aifudogs/gateway-core'

/** The default request body cap: 32 MB. */
export const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024

/** The most response text a `full_payload` audit record retains (1 MiB). */
export const AUDIT_PAYLOAD_LIMIT = 1024 * 1024

/** The routes the gateway owns. */
export const ROUTES = {
  chat: '/v1/chat/completions',
  embeddings: '/v1/embeddings',
  messages: '/v1/messages',
  models: '/v1/models',
  healthz: '/healthz',
  readyz: '/readyz',
  drain: '/drain',
  adminStatus: '/admin/api/status',
  adminEvents: '/admin/api/events',
  adminCacheLint: '/admin/api/cache/lint',
  adminCacheEconomics: '/admin/api/cache/economics',
  metrics: '/metrics',
} as const

/** Read a request body, refusing one over the cap. */
export async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > maxBytes) {
      throw new GatewayError('invalid_request', `the request body exceeds the ${maxBytes}-byte limit`, { maxBytes })
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The delta-seconds `Retry-After` value a 429 should carry.
 *
 * The provider's delay is already parsed into `GatewayError.details.retryAfterMs`
 * (`@aifudogs/gateway-provider`'s `upstreamError`). When the gateway knows the
 * number it publishes it, ceiled to whole seconds because the header is
 * delta-seconds. When it does not, the header is **absent**: inventing a delay
 * would make the gateway's guess a promise the provider never made.
 * @param error - the failure about to be rendered.
 * @returns the header value, or `undefined` when none is known.
 */
export function retryAfterSeconds(error: unknown): number | undefined {
  if (!(error instanceof GatewayError) || error.code !== 'rate_limited') return undefined
  const value = error.details.retryAfterMs
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.ceil(value / 1000)
}

/** Send a structured error body. */
export function sendError(res: ServerResponse, error: unknown): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const status = error instanceof GatewayError ? error.status : 500
  const retryAfter = retryAfterSeconds(error)
  res.writeHead(status, {
    'content-type': 'application/json',
    ...(retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) }),
  })
  res.end(JSON.stringify(toErrorBody(error)))
}

/** Send a gateway-generated refusal in Anthropic's Messages error envelope. */
export function sendAnthropicError(res: ServerResponse, error: unknown, statusOverride?: number): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const status = statusOverride ?? (error instanceof GatewayError ? error.status : 500)
  const type = anthropicErrorType(status)
  const message = error instanceof Error ? error.message : 'the gateway could not serve this request'
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: { type, message } }))
}

/**
 * Refuse a method the route does not serve, before the body is read.
 *
 * Routes are exact-path handlers on `dsh-host-webserver`, which matches the
 * path but not the method, so the handler must. A request that reaches this
 * point has not been admitted and its body has not been consumed: a wrong
 * method is answered with `405` and `Allow`, never with a body-parsing error.
 * @param req - the inbound request.
 * @param res - the response, for the refusal.
 * @param allow - the methods the route serves.
 * @returns whether the request may proceed.
 */
export function requireMethod(req: IncomingMessage, res: ServerResponse, allow: readonly string[]): boolean {
  const method = req.method ?? 'GET'
  if (allow.includes(method)) return true
  res.writeHead(405, { allow: allow.join(', '), 'content-type': 'application/json' })
  res.end(JSON.stringify({
    error: {
      code: 'invalid_request',
      message: `method ${method} is not allowed on this route`,
      details: { allow },
    },
  }))
  return false
}

/** Send a JSON body. */
export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** Parse a JSON body with the gateway's error taxonomy. */
export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new GatewayError('invalid_request', 'the request body is not valid JSON')
  }
}

/** The model a body names, when it names one. */
export function modelOf(body: unknown): string | undefined {
  const model = (body as { model?: unknown } | undefined)?.model
  return typeof model === 'string' && model.length > 0 ? model : undefined
}
