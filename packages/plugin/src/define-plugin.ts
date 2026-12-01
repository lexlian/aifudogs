// SPDX-License-Identifier: Apache-2.0
/**
 * `definePlugin` — the gateway's plugin authoring surface over Cordis.
 *
 * A plugin declares the phases it participates in, its priority within them,
 * and what happens when it throws. The runtime owns the ordering; the plugin
 * only names a slot.
 */

import type { Context } from '@aifudogs/cordis'
import { resolvePolicy } from './failure.ts'
import type { FailurePolicy } from './failure.ts'
import type { HookRegistry } from './hooks.ts'
import { assertPhaseDeclaration } from './phase.ts'
import type { Phase } from './phase.ts'
import type { Awaitable } from './types.ts'

/** The options a plugin declares. */
export interface PluginOptions {
  /**
   * The plugin's name. It is the name every failure, metric, and log line is
   * attributed to, so it must be stable and unique within the runtime.
   */
  readonly name: string
  /** The single phase the plugin participates in. */
  readonly phase?: Phase
  /** The phases the plugin participates in, in ascending canonical order. */
  readonly phases?: readonly Phase[]
  /** The plugin's priority within its phases. Lower numbers run earlier. */
  readonly priority?: number
  /**
   * What happens when the plugin throws. Either one policy for every phase,
   * or a policy per phase. The default is `fail-closed`.
   */
  readonly onError?: FailurePolicy | Partial<Record<Phase, FailurePolicy>>
  /**
   * The plugin's body. It runs once, when the plugin is loaded, and every
   * registration it makes is owned by its own context.
   * @param ctx - the plugin's own context.
   * @param hooks - the contribution surface.
   */
  apply(ctx: Context, hooks: HookRegistry): Awaitable<void> | void
}

/** A validated plugin. */
export interface GatewayPlugin {
  /** The plugin's name. */
  readonly name: string
  /** The phases the plugin participates in, in ascending canonical order. */
  readonly phases: readonly Phase[]
  /** The plugin's priority within its phases. */
  readonly priority: number
  /**
   * The failure policy that applies to one phase.
   * @param phase - the phase.
   * @returns the policy.
   */
  policyFor(phase: Phase): FailurePolicy
  /**
   * The plugin's body.
   * @param ctx - the plugin's own context.
   * @param hooks - the contribution surface.
   */
  apply(ctx: Context, hooks: HookRegistry): Awaitable<void> | void
}

/**
 * Define a gateway plugin.
 *
 * The declaration is validated here, so an invalid phase combination is
 * rejected at authoring time; the runtime validates it again at registration,
 * because the runtime is what enforces the ordering.
 * @param options - the plugin's declaration.
 * @returns the validated plugin.
 * @throws {PhaseOrderError} when the declared phases are invalid.
 */
export function definePlugin(options: PluginOptions): GatewayPlugin {
  const name = options.name.trim()
  if (!name) {
    throw new Error('aifudogs: a plugin must have a name')
  }
  const phases = options.phases ?? (options.phase ? [options.phase] : [])
  assertPhaseDeclaration(name, phases)
  const priority = options.priority ?? 0
  const declared = options.onError
  return {
    name,
    phases: [...phases],
    priority,
    policyFor: phase => resolvePolicy(declared, phase),
    apply: options.apply,
  }
}
