// SPDX-License-Identifier: Apache-2.0
/**
 * The per-plugin failure policy.
 *
 * A plugin cannot crash the gateway, and its silence can never be read as
 * "allow". Every plugin declares what happens when it throws:
 *
 * - `fail-closed` — the request fails. This is the default for a first-party
 *   plugin, because a silently unprotected request is worse than a loud
 *   failure.
 * - `fail-open` — the request continues without this plugin's effect. The
 *   degradation is recorded on the request scope and reported to the error
 *   sink, so it is visible rather than silent.
 * - `skip` — the request continues, and the plugin is disabled for the rest
 *   of *this* request. A plugin that cannot serve a request is not asked
 *   again for it.
 *
 * The policy is declared per plugin and may be narrowed per phase: a budget
 * check is fail-closed, while the audit append that records the outcome may
 * be fail-open.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { Phase } from './phase.ts'

/**
 * The part of a scope the failure path reads.
 *
 * Both the admission view and the request scope satisfy it, so the same
 * containment logic serves both boundaries. Moved here from `runtime.ts` so
 * the phase executor and the chunk waterfall share one contract.
 */
export interface FailureScope {
  readonly requestId: string
  isDisabled(plugin: string): boolean
  markDegraded(plugin: string, phase: Phase, reason: string): void
  disable(plugin: string, reason: string, phase?: Phase): void
}

/** What happens to a request when a plugin throws. */
export type FailurePolicy = 'fail-open' | 'fail-closed' | 'skip'

/** The policy a plugin gets when it declares none. */
export const DEFAULT_FAILURE_POLICY: FailurePolicy = 'fail-closed'

/**
 * Resolve the policy that applies to one phase of one plugin.
 * @param declared - the plugin's declared policy, per phase or global.
 * @param phase - the phase being executed.
 * @returns the policy that applies.
 */
export function resolvePolicy(
  declared: FailurePolicy | Partial<Record<Phase, FailurePolicy>> | undefined,
  phase: Phase,
): FailurePolicy {
  if (declared === undefined) return DEFAULT_FAILURE_POLICY
  if (typeof declared === 'string') return declared
  return declared[phase] ?? DEFAULT_FAILURE_POLICY
}

/** Every policy name, for schema validation and documentation. */
export const FAILURE_POLICIES: readonly FailurePolicy[] = ['fail-open', 'fail-closed', 'skip']

/**
 * Test whether a value names a failure policy.
 * @param value - the candidate.
 * @returns whether it is a policy name.
 */
export function isFailurePolicy(value: unknown): value is FailurePolicy {
  return typeof value === 'string' && (FAILURE_POLICIES as readonly string[]).includes(value)
}

// ─────────────────────────────────────────────────────────────────────────────
// Failure containment — the one executor for every plugin surface
// ─────────────────────────────────────────────────────────────────────────────

/** The normalised shape every surface reports when a plugin throws. */
export interface ContainedFailureReport {
  readonly plugin: string
  readonly phase: Phase
  readonly policy: FailurePolicy
  readonly requestId: string
  readonly error: unknown
  /** Whether the throw was a deliberate `GatewayError` (a decision, not a fault). */
  readonly deliberate: boolean
  readonly message: string
  readonly at: string
}

/** The three outcomes a failure policy can produce. */
export type ContainedFailureOutcome = 'fail-closed' | 'fail-open' | 'skip'

/** The inputs to {@link containFailure}. */
export interface ContainFailureInput {
  readonly plugin: string
  readonly phase: Phase
  readonly error: unknown
  /**
   * The already-resolved policy. Which policy governs a failure stays a
   * caller-side fact — the phase executor resolves route overrides, the chunk
   * waterfall reads the inspector's stamped declaration — but what that policy
   * *means* is defined here once.
   */
  readonly policy: FailurePolicy
  readonly scope: FailureScope
  /**
   * Extra fields merged into a `plugin_failure`'s `details`. The phase executor
   * passes `{ route }`; the waterfall passes nothing, so its payload has no
   * route. Route data is deliberately caller-owned, not a containment fact.
   */
  readonly details?: Readonly<Record<string, unknown>>
  /**
   * Receives the normalised report exactly once, before the outcome is applied.
   * The caller decides where it goes (error sink plus guarded event emission on
   * the phase path, `onFailure` on the chunk path).
   */
  readonly onReport?: (report: ContainedFailureReport) => void
  /**
   * Receives the outcome just before it is applied — and, for `fail-closed`,
   * before the throw — so the caller can record its span and counters without
   * owning the policy decision.
   */
  readonly onOutcome?: (outcome: ContainedFailureOutcome) => void | Promise<void>
}

/**
 * Contain one plugin failure under its governing policy.
 *
 * This is the single executor shared by the phase runtime and the chunk
 * waterfall. It normalises the message, emits one report, then applies the
 * policy:
 *
 * - `fail-closed` rethrows a deliberate `GatewayError` unchanged (a 403/402 is
 *   a decision, not a fault) and wraps any other throw as `plugin_failure`;
 * - `fail-open` records a degradation on the scope and lets the request on;
 * - `skip` disables the plugin on the scope for the rest of the request.
 *
 * Caller-side facts stay with the callers: spans and route details are owned by
 * the phase executor, and the chunk waterfall keeps its own local `disabled`
 * `Set` *in addition* to `scope.disable` — a generator-local guard that keeps a
 * failing inspector from being re-entered even if the scope handed to it does
 * not implement disablement. That dual disable is deliberate; this helper only
 * owns the scope-level half.
 *
 * @param input - the plugin, phase, throw, resolved policy, scope and hooks.
 * @returns when the request continues (`fail-open` / `skip`).
 * @throws the original `GatewayError` or a `plugin_failure` for `fail-closed`.
 */
export async function containFailure(input: ContainFailureInput): Promise<void> {
  const { plugin, phase, error, policy, scope, details, onReport, onOutcome } = input
  const message = error instanceof Error ? error.message : String(error)
  const deliberate = error instanceof GatewayError
  onReport?.({
    plugin,
    phase,
    policy,
    requestId: scope.requestId,
    error,
    deliberate,
    message,
    at: new Date().toISOString(),
  })
  if (policy === 'fail-closed') {
    await onOutcome?.('fail-closed')
    if (deliberate) throw error
    throw new GatewayError(
      'plugin_failure',
      `plugin "${plugin}" failed in phase "${phase}": ${message}`,
      { plugin, phase, policy, cause: message, ...details },
    )
  }
  if (policy === 'skip') {
    await onOutcome?.('skip')
    scope.disable(plugin, message, phase)
    return
  }
  await onOutcome?.('fail-open')
  scope.markDegraded(plugin, phase, message)
}
