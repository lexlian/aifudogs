// SPDX-License-Identifier: Apache-2.0
/**
 * Strict-version mode resolution.
 *
 * The switch is a control-plane publishing policy: `on` keeps the reviewed
 * draft → validate → approve → activate flow, `off` auto-publishes an internal
 * version on every mutation. It is a bootstrap fact with a persisted console
 * override; it is never part of the signed bundle and data planes ignore it.
 */

import type { DeployEnv } from './config.ts'
import { StartupError } from './diagnostics.ts'

/** Where the effective value came from. */
export type StrictVersionModeSource = 'override' | 'bootstrap' | 'default' | 'prod-locked'

/** The persisted console override, when one exists. */
export interface StrictVersionModeOverride {
  readonly strict: boolean
  readonly updatedAt: string
  readonly updatedBy: string
}

/** The effective mode plus the facts the console displays. */
export interface StrictVersionModeState {
  readonly strictVersionMode: boolean
  readonly source: StrictVersionModeSource
  /** Prod is always locked on and refuses the toggle. */
  readonly locked: boolean
  readonly deployEnv: DeployEnv
  readonly updatedAt?: string
  readonly updatedBy?: string
}

/** The inputs the composition root reads at startup and after a toggle. */
export interface StrictVersionModeInput {
  readonly deployEnv: DeployEnv
  /** `bootstrap.gatewayBundle.strictVersionMode`, when the file states it. */
  readonly bootstrap?: boolean | undefined
  /** The persisted console override, when one exists. */
  readonly override?: StrictVersionModeOverride | undefined
  readonly approvals?: 'single' | 'two' | undefined
  readonly configPath?: string | undefined
}

/** The environment default: only dev auto-publishes. */
export function defaultStrictVersionMode(deployEnv: DeployEnv): boolean {
  return deployEnv !== 'dev'
}

/**
 * Resolve the effective mode and enforce the two hard refusals.
 *
 * Resolution is override → bootstrap → environment default. Prod ignores any
 * override and locks the value on; a prod file that explicitly says `false`
 * is a startup error rather than a silent clamp. `approvals: two` cannot
 * coexist with `off`, because off mode has no approval step.
 * @param input - environment, optional file value, override and approval mode.
 * @returns the effective state the control plane and console use.
 * @throws {StartupError} for a forbidden prod/approvals combination.
 */
export function resolveStrictVersionMode(input: StrictVersionModeInput): StrictVersionModeState {
  const { deployEnv, bootstrap, override, approvals } = input
  if (deployEnv === 'prod' && bootstrap === false) {
    throw new StartupError({
      stage: 'config',
      cause: 'strictVersionMode cannot be off in prod',
      path: input.configPath ?? 'gateway.config.yaml',
      expected: 'strictVersionMode: true, or omit it (prod default is on)',
      received: 'strictVersionMode: false',
      resolvedConfig: input.configPath ?? 'gateway.config.yaml',
      next: 'use the reviewed draft → validate → activate flow in prod',
    })
  }

  const strictVersionMode = deployEnv === 'prod'
    ? true
    : override?.strict ?? bootstrap ?? defaultStrictVersionMode(deployEnv)
  if (!strictVersionMode && approvals === 'two') {
    throw new StartupError({
      stage: 'config',
      cause: 'strictVersionMode off cannot be combined with approvals: two',
      path: input.configPath ?? 'gateway.config.yaml',
      expected: 'strictVersionMode: true with approvals: two, or approvals: single with strictVersionMode: off',
      received: 'strictVersionMode: false and approvals: two',
      resolvedConfig: input.configPath ?? 'gateway.config.yaml',
      next: 'turn strict version mode on, or set approvals to single',
    })
  }

  const source: StrictVersionModeSource = deployEnv === 'prod'
    ? 'prod-locked'
    : override !== undefined
      ? 'override'
      : bootstrap !== undefined
        ? 'bootstrap'
        : 'default'
  return {
    strictVersionMode,
    source,
    locked: deployEnv === 'prod',
    deployEnv,
    ...(deployEnv === 'prod' || override === undefined
      ? {}
      : { updatedAt: override.updatedAt, updatedBy: override.updatedBy }),
  }
}
