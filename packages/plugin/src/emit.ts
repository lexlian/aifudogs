// SPDX-License-Identifier: Apache-2.0
/**
 * The `emit` starvation guard.
 *
 * Cordis's `emit` runs its listeners in a plain loop: one synchronous throw
 * starves every listener behind it. For the gateway that is a governance
 * failure, not an ergonomics one — a throwing notification listener must not
 * silently disable the policy listeners behind it.
 *
 * The vendored Cordis keeps the harness's callback enumeration
 * (`EventsService.dispatch`), so the guard needs no patch to the framework:
 * it enumerates the listeners itself and contains each failure.
 */

import type { Context } from '@aifudogs/cordis'

/** The outcome of one guarded emit. */
export interface GuardedEmitResult {
  /** How many listeners ran without throwing. */
  readonly delivered: number
  /** The errors the listeners threw. */
  readonly errors: readonly unknown[]
}

/**
 * Emit an event without letting one listener starve the others.
 *
 * Every listener runs; a listener that throws is recorded and the remaining
 * listeners still run. The caller decides what to do with the errors — the
 * runtime reports them to the error sink.
 * @param ctx - the context whose event bus carries the event.
 * @param name - the event name.
 * @param args - the event arguments.
 * @returns how many listeners ran, and the errors they threw.
 */
export function emitGuarded(ctx: Context, name: string, ...args: unknown[]): GuardedEmitResult {
  const errors: unknown[] = []
  let delivered = 0
  let listeners: Array<(...listenerArgs: unknown[]) => unknown>
  try {
    listeners = ctx.events.dispatch('emit', [name, ...args]) as Array<(...listenerArgs: unknown[]) => unknown>
  } catch (error) {
    return { delivered: 0, errors: [error] }
  }
  for (const listener of listeners) {
    try {
      listener(...args)
      delivered++
    } catch (error) {
      errors.push(error)
    }
  }
  return { delivered, errors }
}
