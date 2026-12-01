// SPDX-License-Identifier: Apache-2.0
/**
 * Admission: the one place a data-plane request becomes a request scope.
 *
 * Identity is decided at admission, before the request scope exists (D29):
 * the `auth` phase sees the transport record only — headers, client address,
 * proxy verdict, listener — never the body. A refused admission mints no
 * fiber, and a route cannot reach its handler without having been admitted.
 *
 * The wrapper also owns the two counters the console reports. Every data-plane
 * route counts a request, and every error the wrapper catches counts a
 * failure; the five hand-copied wrappers this replaces already disagreed.
 * See `docs/architecture.md` §3 for the request path.
 */

import { randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http'
import { GatewayError, formatTraceparent, generateTraceId, parseTraceparent, requestIdFrom } from '@aifudogs/gateway-core'
import type { GatewayAction } from '@aifudogs/gateway-core'
import { createRequestScope, setTraceId } from '@aifudogs/gateway-plugin'
import type { Context, GatewayRuntime, RequestScope, RequestScopeHandle } from '@aifudogs/gateway-plugin'
import { resolveClientAddress } from './peer.ts'
import { requireMethod, sendError } from './transport.ts'

/** The data plane's request and failure counters, as the console reports them. */
export class AdmissionCounters {
  private requestCount = 0
  private failureCount = 0

  /** How many requests reached a route handler. */
  get requests(): number {
    return this.requestCount
  }

  /** How many of them the admission wrapper caught an error for. */
  get failures(): number {
    return this.failureCount
  }

  /** Count one request, after its method check. */
  countRequest(): void {
    this.requestCount++
  }

  /** Count one caught failure. */
  countFailure(): void {
    this.failureCount++
  }
}

/** The result of admitting one request: its scope and the transport facts. */
export interface OpenRequest {
  readonly handle: RequestScopeHandle
  readonly client: { readonly address: string | undefined; readonly trusted: boolean }
}

/** The request facts an admitted handler receives. */
export interface AdmittedRequest {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  /** The request id, the client's if it supplied one. */
  readonly id: string
  readonly scope: RequestScope
  readonly handle: RequestScopeHandle
  /** The resolved W3C trace context, for the routes that resolve one. */
  readonly trace?: { readonly traceId: string; readonly traceparent: string }
}

/** What a route does once its request is admitted. */
export type AdmittedHandler = (request: AdmittedRequest) => Promise<void>

/** The options a route passes to the admission wrapper. */
export interface AdmissionOptions {
  /** The methods the route serves; a wrong one is `405` before the body. */
  readonly allow: readonly string[]
  /**
   * How a refusal and a caught error are rendered. The Anthropic route needs
   * its own envelope, so this is an option rather than a positional argument.
   */
  readonly renderRefusal?: (res: ServerResponse, error: unknown) => void
  /** Resolve and echo a W3C trace context (the chat route does). */
  readonly trace?: boolean
}

/** The wrapper every data-plane route registers. */
export type WithAdmission = (
  action: GatewayAction,
  options: AdmissionOptions,
  handler: AdmittedHandler,
) => (req: IncomingMessage, res: ServerResponse) => Promise<void>

/** The seams admission needs from the composition root. */
export interface AdmissionDeps {
  readonly ctx: Context
  readonly runtime: GatewayRuntime
  readonly listener: 'data' | 'control'
  readonly counters: AdmissionCounters
  /** The CIDRs trusted to set `X-Forwarded-For`. */
  readonly trustedProxies: readonly string[]
  /**
   * Called when the credential itself was missing or invalid (a 401).
   *
   * The identity plugins refuse by *not* assigning a principal: nothing throws,
   * so the runtime's error sink never sees it and the `auth` gate would
   * otherwise have no counter. An `unavailable` refusal is not routed
   * here — a throwing auth plugin is already a contained failure the runtime
   * reports, and counting both would double the gate.
   */
  readonly credentialRefused?: () => void
  /**
   * Called once for every admission attempt, admitted or refused. The `auth`
   * gate is decided here, before a request scope exists, so this is the only
   * place that sees all attempts; the runtime's phase observer misses a
   * refusal that mints no scope.
   */
  readonly authAttempt?: () => void
}

/** The request id, the client's if it supplied one. */
function requestIdOf(headers: IncomingHttpHeaders): string {
  return requestIdFrom(headers) ?? `req_${randomUUID()}`
}

/** Set the request-id response headers. */
function setRequestHeaders(res: ServerResponse, id: string): void {
  res.setHeader('x-request-id', id)
  res.setHeader('x-gateway-request-id', id)
}

/**
 * Resolve the request's trace context.
 *
 * A well-formed inbound `traceparent` is continued and echoed; an absent or
 * malformed one starts a new trace and is also echoed, so a client can
 * correlate the request with its own logs.
 */
function resolveTrace(req: IncomingMessage, res: ServerResponse): { traceId: string; traceparent: string } {
  const inbound = parseTraceparent(req.headers.traceparent)
  const traceId = inbound?.traceId ?? generateTraceId()
  const traceparent = formatTraceparent({ version: '00', traceId, spanId: inbound?.spanId ?? traceId.slice(16), sampled: inbound?.sampled ?? true })
  res.setHeader('traceparent', traceparent)
  return { traceId, traceparent }
}

/** Build the admission seam for one server instance. */
export function createAdmission(deps: AdmissionDeps): {
  openRequest: (
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    action: GatewayAction,
    renderRefusal?: (res: ServerResponse, error: unknown) => void,
  ) => Promise<OpenRequest | undefined>
  withAdmission: WithAdmission
} {
  /** The socket or trusted-proxy address, and whether it was forwarded. */
  const clientOf = (req: IncomingMessage): { readonly address: string | undefined; readonly trusted: boolean } => {
    const forwardedFor = req.headers['x-forwarded-for']
    const client = resolveClientAddress(
      req.socket.remoteAddress,
      Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor,
      deps.trustedProxies,
    )
    return { address: client.address, trusted: client.trusted }
  }

  /**
   * Admit a request and mint its scope (D29).
   *
   * Admission runs the `auth`-phase plugins **before** the body is read:
   * identity is decided from the transport, and an unauthenticated caller
   * must not be able to make the gateway parse anything. A refusal answer
   * is written here, so no route repeats the 401/403 shape.
   * @param req - the inbound request.
   * @param res - the response, for a refusal.
   * @param id - the request id.
   * @param action - the operation the route will perform.
   * @param renderRefusal - how the refusal is rendered.
   * @returns the scope handle, or `undefined` when the request was refused.
   */
  const openRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    id: string,
    action: GatewayAction,
    renderRefusal: (response: ServerResponse, error: unknown) => void = sendError,
  ): Promise<OpenRequest | undefined> => {
    const client = clientOf(req)
    // One `auth` observation per attempt, before the outcome is known. A
    // refused credential still reached the gate; counting only successes
    // would understate the gate's denominator (D-C10-8).
    deps.authAttempt?.()
    const admission = await deps.runtime.admit({
      requestId: id,
      headers: req.headers,
      clientAddress: client.address ?? '',
      trusted: client.trusted,
      listener: deps.listener,
    }, { route: action })
    if (!admission.ok) {
      // A missing or invalid credential is a refusal at the `auth` gate. It is
      // a clean outcome, not a contained plugin failure, so the runtime never
      // reports it; the composition root's counter is what makes the gate
      // visible.
      if (admission.reason === 'unauthenticated') deps.credentialRefused?.()
      renderRefusal(res, admission.reason === 'unavailable'
        ? new GatewayError('unavailable', 'the credential could not be verified')
        : new GatewayError('unauthorized', 'the credential is missing or invalid'))
      return undefined
    }
    // The tenant comes from the principal, never from the wire (D29). The
    // cache namespace is derived once inside createRequestScope from the same
    // (tenant, principal) pair — no second derivation here.
    const handle = await createRequestScope(deps.ctx, {
      requestId: id,
      tenant: admission.tenant,
      principal: admission.principal,
      carry: admission.state,
    })
    handle.scope.setData('clientAddress', client.address)
    handle.scope.setData('clientTrusted', client.trusted)
    return { handle, client }
  }

  /**
   * Wrap a data-plane handler with the lifecycle every route shares.
   *
   * The order is a contract: response identity headers, method refusal (405
   * with `Allow`, before a body byte), counters, admission, the handler, and
   * disposal. A refusal by admission is not a failure count — the caller's
   * request never entered the route.
   */
  const withAdmission: WithAdmission = (action, options, handler) => async (req, res) => {
    const id = requestIdOf(req.headers)
    setRequestHeaders(res, id)
    // The path matched, not the method. Refuse a wrong method before
    // admission and before a single body byte is read.
    if (!requireMethod(req, res, options.allow)) return
    deps.counters.countRequest()
    const trace = options.trace === true ? resolveTrace(req, res) : undefined
    const renderRefusal = options.renderRefusal ?? sendError
    let handle: RequestScopeHandle | undefined
    try {
      // Identity first, body second: an unauthenticated caller never makes
      // the gateway parse anything (D29).
      const opened = await openRequest(req, res, id, action, renderRefusal)
      if (opened === undefined) return
      handle = opened.handle
      if (trace !== undefined) setTraceId(handle.scope, trace.traceId)
      await handler({
        req,
        res,
        id,
        scope: handle.scope,
        handle,
        ...(trace === undefined ? {} : { trace }),
      })
    } catch (error) {
      deps.counters.countFailure()
      renderRefusal(res, error)
    } finally {
      if (handle !== undefined) await handle.dispose()
    }
  }

  return { openRequest, withAdmission }
}
