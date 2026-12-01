// SPDX-License-Identifier: Apache-2.0
/**
 * The request scope.
 *
 * The gateway's isolation boundary is the **request**: tenant, API key, budget
 * scope, cache namespace, streaming window, audit correlation id. Cordis's
 * fiber lifetime is plugin-scoped, not request-scoped, so the request scope is
 * built on the harness's `dsh-scope` primitive: `createScope` mints a scope
 * under a live context and owns every registration made through it, and the
 * scope's disposer unwinds them at request end.
 *
 * **The recorded decision.** The scope *is* derived from a
 * Cordis context, but plugins never receive that context. They receive the
 * bounded {@link RequestScope} view below. A Cordis-derived context inherits
 * ambient authority — every plugin could reach every service — which is
 * inappropriate for a per-request object that plugins must not be able to
 * mutate globally. The runtime holds the scoped context;
 * the plugin sees the view.
 */

import type { Context } from '@aifudogs/cordis'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Principal } from '@aifudogs/gateway-core'
import type { AdmissionState } from './admission.ts'
import type { Phase } from './phase.ts'
import { createScopeState } from './scope-state.ts'
import type { Degradation } from './scope-state.ts'
import type { BudgetReservation } from './state.ts'

export type { Degradation } from './scope-state.ts'

/**
 * The scope-data key the request's data class is stored under.
 *
 * The Tier-A guardrail produces it in the `request` phase and the `authorize`
 * phase reads it. It is a shared constant, not a header name: no request
 * header may set it (D-abac-authoring).
 */
export const DATA_CLASS_KEY = 'gateway.policy.dataClass'

/**
 * The scope-data key the authorization verdict is stored under.
 *
 * The `authorize` plugin writes it and the `audit` plugin reads it, so the
 * record can name both the data class the guardrail produced and the rule the
 * policy applied (D-abac-authoring). It is scratch data on the request scope,
 * not an identity attribute.
 */
export const POLICY_DECISION_KEY = 'gateway.policy.decision'

/** The verdict the `authorize` phase records for audit. */
export interface PolicyDecisionRecord {
  /** Whether the request was permitted. */
  readonly allowed: boolean
  /** The stable reason code. */
  readonly reason?: string
  /** The rule that decided it, when the engine named one. */
  readonly rule?: string
  /** The data class the guardrail produced, when one was produced. */
  readonly dataClass?: string
}

/**
 * The bounded, per-request view a plugin receives.
 *
 * It carries the request's identity and authority, its budget handle, its
 * cache namespace, and the degradation record. It deliberately carries no
 * Cordis context, no process handle, and no mutable global.
 */
export interface RequestScope {
  /** The request id, echoed to the client. */
  readonly requestId: string
  /**
   * The tenant the request belongs to.
   *
   * Derived from the principal at admission and never from the wire: a request
   * header, a model prefix, or a body field must not be able to move a caller
   * into another tenant (D29).
   */
  readonly tenant: string
  /**
   * The principal admission verified.
   *
   * Required, and fixed for the request's lifetime. The scope is only minted
   * after admission, so no phase after `auth` has to handle "no principal" —
   * the invariant graph already forbids that state (D29).
   */
  readonly principal: Principal
  /** The budget reservation, once the `budget` phase has taken one. */
  readonly budget?: BudgetReservation
  /** The cache namespace this request may read and write. */
  readonly cacheNamespace: string
  /** Every degradation recorded during this request. */
  readonly degradations: readonly Degradation[]
  /** Whether the named plugin is still enabled for this request. */
  isDisabled(plugin: string): boolean
  /** Record a degradation; it is visible on the request, never silent. */
  markDegraded(plugin: string, phase: Phase, reason: string): void
  /**
   * Disable a plugin for the remainder of this request.
   * @param plugin - the plugin name.
   * @param reason - why it was disabled.
   * @param phase - the phase the failure happened in; defaults to `request`.
   */
  disable(plugin: string, reason: string, phase?: Phase): void
  /** Store per-request scratch data under a plugin-owned key. */
  setData(key: string, value: unknown): void
  /** Read per-request scratch data. */
  getData(key: string): unknown
}

/** The options a request scope is created with. */
export interface CreateRequestScopeOptions {
  /** The request id. */
  requestId: string
  /** The tenant the request belongs to; normally `principal.tenant`. */
  tenant: string
  /** The principal admission verified. */
  principal: Principal
  /** The budget reservation, when one was taken before the scope was built. */
  budget?: BudgetReservation
  /**
   * What admission recorded before the scope existed.
   *
   * A plugin disabled during admission stays disabled for the request: the
   * degradation must not be forgotten by the hand-off between the two objects.
   */
  carry?: AdmissionState
}

/** A live request scope and its disposal boundary. */
export interface RequestScopeHandle {
  /** The bounded view handed to plugins. */
  readonly scope: RequestScope
  /**
   * The scoped Cordis context.
   *
   * The runtime uses it for per-request registrations. It is not part of the
   * plugin-facing contract.
   */
  readonly ctx: Context
  /** The scope key, for scope-filtered event routing. */
  readonly key: object
  /** Dispose the scope: every registration made under it unwinds. */
  dispose(): Promise<void>
}

/**
 * Derive the cache namespace a request may use.
 *
 * D81: the namespace is the ONE node the credential names. Two credentials in
 * different nodes must not share a cache entry, and under the open tree the
 * node is not necessarily an "application". `createRequestScope` is the only
 * request-path caller; fixtures derive their expected value through this
 * function rather than overriding the scope's result.
 * @param tenant - the tenant.
 * @param principal - the principal, when known.
 * @returns the namespace.
 */
export function deriveCacheNamespace(tenant: string, principal?: Principal): string {
  const orgUnit = principal?.orgUnitId
  // The organization's own root is not a narrower namespace than the tenant,
  // so it does not get a redundant suffix.
  return orgUnit !== undefined && orgUnit !== tenant ? `${tenant}/${orgUnit}` : tenant
}

/**
 * Mint a request scope under a live context.
 *
 * The scope owns a fiber, so any registration made through the scoped context
 * is unwound when the scope is disposed — the request's lifetime model, which
 * Cordis does not provide on its own.
 * @param ctx - the live context the request runs under.
 * @param options - the request's identity and authority.
 * @returns the scope and its disposal boundary.
 */
export async function createRequestScope(ctx: Context, options: CreateRequestScopeOptions): Promise<RequestScopeHandle> {
  // D29: the tenant is the principal's, never a wire value. Admission produces
  // the principal and every request-path caller passes `tenant: principal.tenant`;
  // a mismatch means a caller tried to move the request into another tenant, so
  // fail loudly instead of silently reassigning it. Fixtures that omit the
  // principal keep their explicit tenant.
  if (options.principal !== undefined && options.tenant !== options.principal.tenant) {
    throw new Error(
      `createRequestScope: tenant "${options.tenant}" does not match principal tenant "${options.principal.tenant}" (D29: the tenant comes from the principal, never from the wire)`,
    )
  }
  const tenant = options.principal?.tenant ?? options.tenant
  const key = Object.freeze({ requestId: options.requestId })
  const minted = createScope(ctx, key)
  const state = createScopeState(options.carry, 'request')
  // One derivation, here: the namespace is the credential's one org-unit node
  // (D81). No call site may override it — a fixture that wanted a different
  // namespace must build a different principal instead.
  const cacheNamespace = deriveCacheNamespace(options.tenant, options.principal)

  const scope: RequestScope = {
    requestId: options.requestId,
    tenant,
    principal: options.principal,
    ...(options.budget ? { budget: options.budget } : {}),
    cacheNamespace,
    ...state,
  }

  return {
    scope,
    ctx: minted.ctx,
    key,
    dispose: () => minted.dispose(),
  }
}

/**
 * Build a scope-filtered event carrier for one request.
 *
 * A listener registered under the request's scope receives that request's
 * events and no other request's, without the plugin having to filter by
 * request id itself.
 *
 * **Scope filtering is a registration-lifetime concern, not a request-path
 * facility.** The gateway's request path has no event emitter that dispatches
 * against a per-request carrier, so this helper has no production caller. It is
 * kept as a test/support seam: the built-artefact integration suite
 * (`tests/integration/plugin-runtime.spec.ts`) uses it to prove the single-Cordis
 * instance property, which the scope filter's module-local symbol depends on
 * (the "single-instance trap"). Unit tests can drive the same contract through
 * `dsh-scope`'s `scopeTarget` primitive directly. Do not add a dispatch here
 * without a real request-path consumer — that would be a new feature, not a
 * refactor.
 * @param base - the subject or service whose filter is preserved.
 * @param handle - the request scope.
 * @returns the carrier to dispatch against.
 */
export function requestEventTarget<T extends object>(base: T, handle: RequestScopeHandle): T {
  return scopeTarget(base, handle.key) as T
}
