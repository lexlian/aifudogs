// SPDX-License-Identifier: Apache-2.0
/**
 * The bounded state admission and the request scope share.
 *
 * An auth plugin and a request-phase plugin observe the same three facts: which
 * plugins degraded, which plugins were disabled, and the scratch data they
 * wrote. Admission runs before a request scope exists and hands its record over
 * at construction, so both surfaces need the same operations on the same
 * mutable arrays — implementing them twice made every change to degradation or
 * disablement semantics a two-site edit.
 *
 * {@link createScopeState} owns the mutable arrays and maps; each surface
 * spreads it into its own view and keeps only the fields the other does not
 * have (the admission principal, the request budget and cache namespace).
 */

import type { AdmissionState } from './admission.ts'
import type { Phase } from './phase.ts'

/** One recorded degradation of a request. */
export interface Degradation {
  /** The plugin that degraded. */
  readonly plugin: string
  /** The phase it degraded in. */
  readonly phase: Phase
  /** Why it degraded. */
  readonly reason: string
}

/** The degradation, disablement, and scratch state both scopes expose. */
export interface ScopeState {
  /** Every degradation recorded so far. */
  readonly degradations: readonly Degradation[]
  /** Whether the named plugin is still enabled for this scope. */
  isDisabled(plugin: string): boolean
  /** Record a degradation; it is visible on the request, never silent. */
  markDegraded(plugin: string, phase: Phase, reason: string): void
  /**
   * Disable a plugin for the remainder of this scope.
   * @param plugin - the plugin name.
   * @param reason - why it was disabled.
   * @param phase - the phase the failure happened in; defaults to the scope's
   * surface default (`auth` for admission, `request` otherwise).
   */
  disable(plugin: string, reason: string, phase?: Phase): void
  /** Store scratch data under a plugin-owned key. */
  setData(key: string, value: unknown): void
  /** Read scratch data. */
  getData(key: string): unknown
}

/**
 * Build the shared bounded state for one admission or one request.
 * @param carry - what admission recorded before the request scope existed.
 * @param defaultPhase - the phase `disable` records when the caller names none.
 * @returns the state view, plus a snapshot to hand to the next surface.
 */
export function createScopeState(
  carry?: AdmissionState,
  defaultPhase: Phase = 'request',
): ScopeState & { snapshot(): AdmissionState } {
  const degradations: Degradation[] = carry ? [...carry.degradations] : []
  const disabled = new Map<string, string>(carry?.disabled ?? [])
  const data = new Map<string, unknown>(carry?.data ?? [])

  const state: ScopeState & { snapshot(): AdmissionState } = {
    degradations,
    isDisabled(plugin: string): boolean {
      return disabled.has(plugin)
    },
    markDegraded(plugin: string, phase: Phase, reason: string): void {
      degradations.push({ plugin, phase, reason })
    },
    disable(plugin: string, reason: string, phase: Phase = defaultPhase): void {
      if (!disabled.has(plugin)) disabled.set(plugin, reason)
      state.markDegraded(plugin, phase, reason)
    },
    setData(key: string, value: unknown): void {
      data.set(key, value)
    },
    getData(key: string): unknown {
      return data.get(key)
    },
    snapshot(): AdmissionState {
      return {
        degradations: [...degradations],
        disabled: new Map(disabled),
        data: new Map(data),
      }
    },
  }

  return state
}
