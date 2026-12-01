// SPDX-License-Identifier: Apache-2.0
/**
 * The plugin-facing contribution surface.
 *
 * A plugin does not register listeners on Cordis's event bus; it contributes
 * handlers to a phase and inspectors to the chunk hook
 * The registry a plugin receives is bound to that plugin's
 * own context, so every registration it makes unwinds when the plugin is
 * unloaded.
 */

import type { GatewayRequest } from '@aifudogs/gateway-core'
import type { AdmissionScope } from './admission.ts'
import type { ChunkInspector } from './chunk.ts'
import type { Phase } from './phase.ts'
import type { RequestScope } from './scope.ts'
import type { Awaitable } from './types.ts'

/**
 * A phase handler.
 *
 * The handler receives the request's bounded scope and the canonical request.
 * It mutates the request in place — recording a route, attaching usage — which
 * is how a phase's contribution reaches the phases after it.
 */
export type HookHandler = (scope: RequestScope, request: GatewayRequest) => Awaitable<void>

/**
 * An `auth`-phase handler.
 *
 * It runs **before** the request scope exists (D29): its input is the admission
 * record, and its output is the principal the scope is minted from. It sees no
 * parsed body and no model, because identity is decided from the transport.
 */
export type AdmissionHandler = (scope: AdmissionScope) => Awaitable<void>

/** Options accepted when a handler or inspector is contributed. */
export interface HookOptions {
  /**
   * The handler's priority within its phase. Lower numbers run earlier. The
   * plugin's own priority is the default.
   */
  readonly priority?: number
}

/** The surface a plugin uses to contribute to the gateway. */
export interface HookRegistry {
  /**
   * Contribute a handler to the `auth` phase.
   *
   * `auth` is the admission boundary: its handler receives the admission
   * record and assigns a principal, and the runtime runs it through
   * `GatewayRuntime.admit()`, never through `run()`.
   * @param phase - the `auth` phase.
   * @param handler - the handler.
   * @param options - the handler's options.
   * @returns a disposer that removes the handler.
   */
  on(phase: 'auth', handler: AdmissionHandler, options?: HookOptions): () => void
  /**
   * Contribute a handler to a request phase.
   *
   * `streamChunk` is deliberately absent: it is not a per-request phase but a
   * per-delta contribution. Contribute an inspector with
   * {@link HookRegistry.contributeChunk} instead. A phase the plugin did not
   * declare is refused when the contribution is made.
   * @param phase - the phase the handler runs in.
   * @param handler - the handler.
   * @param options - the handler's options.
   * @returns a disposer that removes the handler.
   */
  on(phase: Exclude<Phase, 'auth' | 'streamChunk'>, handler: HookHandler, options?: HookOptions): () => void
  /**
   * Contribute a per-chunk inspector.
   *
   * The plugin must declare the `streamChunk` phase; the inspector inherits
   * that phase's failure policy.
   * @param inspector - the inspector.
   * @param options - the inspector's options.
   * @returns a disposer that removes the inspector.
   */
  contributeChunk(inspector: ChunkInspector, options?: HookOptions): () => void
}
