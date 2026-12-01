// SPDX-License-Identifier: Apache-2.0
/**
 * Admission — the identity boundary (D29).
 *
 * The request scope cannot carry the principal, because the principal does not
 * exist until the credential has been verified. The framework this gateway is
 * built on solves the same ordering problem the other way round: it admits a
 * caller first and mints the scope from the admitted subject, with the
 * identity fixed in the constructor and never reassigned
 * (`PeerScope.principal` in `dsh-typert-protocol`). This module is that
 * boundary for us.
 *
 * Admission runs the `auth`-phase plugins against {@link AdmissionScope} — a
 * bounded view of the *admission record*: the request id, the headers, the
 * resolved client address, whether that address came from a trusted proxy, and
 * the listener the request arrived on. It never sees a parsed body: on a
 * multi-tenant network edge, authentication precedes body parsing, and a
 * plugin that could authenticate on body content would invite exactly the
 * ordering bug the boundary exists to prevent.
 *
 * An auth plugin **assigns** a principal. It does not throw for a missing or
 * invalid credential — that is a normal outcome, and admission reports it as
 * `unauthenticated`. It throws only for an infrastructure fault (an IdP that
 * cannot be reached), which admission reports as `unavailable`, so the edge can
 * answer 503 rather than blaming the caller.
 *
 * **There is no anonymous identity.** The gateway is an enterprise network
 * edge, not a local-trust host; "inside the perimeter" does not mean
 * "trusted". A deployment without a configured credential family refuses every
 * data-plane request. Development configures a plaintext key instead
 * (`identity.devKey`, D31).
 */

import type { HeaderBag, Principal } from '@aifudogs/gateway-core'
import type { Phase } from './phase.ts'
import { createScopeState } from './scope-state.ts'
import type { Degradation } from './scope-state.ts'

/** The listener a request arrived on (D19, D29). */
export type GatewayListener = 'data' | 'control'

/**
 * The admission record: everything an auth plugin may read.
 *
 * Deliberately absent: the parsed request, the model, and the body. Identity is
 * decided from the transport, never from what the caller claims.
 */
export interface AdmissionInput {
  /** The gateway's request id. */
  readonly requestId: string
  /** The raw request headers. */
  readonly headers: HeaderBag
  /** The socket or trusted-proxy address the request came from. */
  readonly clientAddress: string
  /** Whether `clientAddress` came from a trusted proxy. */
  readonly trusted: boolean
  /** Which listener accepted the request. */
  readonly listener: GatewayListener
}

/** The bounded view an `auth`-phase plugin receives. */
export interface AdmissionScope {
  /** The gateway's request id. */
  readonly requestId: string
  /** The raw request headers. */
  readonly headers: HeaderBag
  /** The socket or trusted-proxy address. */
  readonly clientAddress: string
  /** Whether the address came from a trusted proxy. */
  readonly trusted: boolean
  /** Which listener accepted the request. */
  readonly listener: GatewayListener
  /**
   * Assign the principal the request acts as.
   *
   * The first assignment wins. A second assignment throws, because two
   * credential families authenticating one request is a misconfiguration and
   * must fail loudly rather than let priority decide identity by accident.
   * @param principal - the verified principal.
   */
  assign(principal: Principal): void
  /** Whether the named plugin is still enabled for this admission. */
  isDisabled(plugin: string): boolean
  /** Record a degradation; it is visible on the request, never silent. */
  markDegraded(plugin: string, phase: Phase, reason: string): void
  /**
   * Disable a plugin for the remainder of this admission.
   * @param plugin - the plugin name.
   * @param reason - why it was disabled.
   * @param phase - the phase the failure happened in; defaults to `auth`.
   */
  disable(plugin: string, reason: string, phase?: Phase): void
  /** Store scratch data under a plugin-owned key. */
  setData(key: string, value: unknown): void
  /** Read scratch data. */
  getData(key: string): unknown
}

/** The state admission carries into the request scope. */
export interface AdmissionState {
  /** Every degradation recorded during admission. */
  readonly degradations: readonly Degradation[]
  /** The plugins disabled during admission, and why. */
  readonly disabled: ReadonlyMap<string, string>
  /** The scratch data admission recorded. */
  readonly data: ReadonlyMap<string, unknown>
}

/** The outcome of admitting one request. */
export type AdmissionOutcome =
  | {
    /** A credential was verified. */
    readonly ok: true
    /** The verified principal. */
    readonly principal: Principal
    /** The tenant the principal belongs to; derived from the principal. */
    readonly tenant: string
    /** The state the request scope must carry. */
    readonly state: AdmissionState
  }
  | {
    /** No principal was assigned. */
    readonly ok: false
    /**
     * `unauthenticated` for a missing, invalid, or expired credential;
     * `unavailable` when an auth plugin itself failed, so the edge can answer
     * 503 instead of blaming the caller.
     */
    readonly reason: 'unauthenticated' | 'unavailable'
    /** The degradations recorded before the refusal. */
    readonly state: AdmissionState
  }

/** A live admission and the privileged read the runtime needs. */
export interface AdmissionHandle {
  /** The bounded view handed to `auth`-phase plugins. */
  readonly scope: AdmissionScope
  /**
   * The principal an auth plugin assigned.
   * @returns the principal, or `undefined` when none was assigned.
   */
  principal(): Principal | undefined
  /**
   * The state the request scope must carry.
   * @returns a snapshot of the degradation, disabled, and scratch records.
   */
  state(): AdmissionState
}

/**
 * Build the admission view handed to `auth`-phase plugins.
 * @param input - the admission record.
 * @returns the bounded view and its privileged read.
 */
export function createAdmissionScope(input: AdmissionInput): AdmissionHandle {
  const state = createScopeState(undefined, 'auth')
  let assigned: Principal | undefined

  const scope: AdmissionScope = {
    requestId: input.requestId,
    headers: input.headers,
    clientAddress: input.clientAddress,
    trusted: input.trusted,
    listener: input.listener,
    ...state,
    assign(principal: Principal): void {
      if (assigned !== undefined) {
        throw new Error(
          `the request already authenticated as "${assigned.principalId ?? assigned.tenant}"; `
          + 'two credential families must not authenticate one request',
        )
      }
      if (principal.tenant.length === 0) throw new Error('a principal must name a tenant')
      assigned = principal
    },
  }

  return {
    scope,
    principal: () => assigned,
    state: () => state.snapshot(),
  }
}
