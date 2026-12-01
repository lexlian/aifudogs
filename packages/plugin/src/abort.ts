// SPDX-License-Identifier: Apache-2.0
/**
 * Request abort and disconnect detection.
 *
 * One `AbortController` belongs to the request, not to a plugin. The HTTP
 * layer creates it, the provider adapter observes its signal, and a plugin
 * (a guardrail, a budget enforcer) can trip it through the bounded scope view
 * with {@link abortRequest}. The reason is preserved so the usage record can
 * distinguish a client hang-up from a guardrail termination.
 */

import type { RequestScope } from './scope.ts'

/** The scope-data key the HTTP layer stores its controller under. */
export const ABORT_CONTROLLER_KEY = 'gateway.abortController'

/** Why a request was aborted. */
export type AbortReason = 'client' | 'guardrail'

/**
 * Attach the request's abort controller to its scope.
 * @param scope - the request scope.
 * @param controller - the controller the HTTP layer owns.
 */
export function attachAbortController(scope: RequestScope, controller: AbortController): void {
  scope.setData(ABORT_CONTROLLER_KEY, controller)
}

/**
 * The request's abort signal, when the HTTP layer attached one.
 * @param scope - the request scope.
 * @returns the signal, or `undefined` outside the HTTP path.
 */
export function requestAbortSignal(scope: RequestScope): AbortSignal | undefined {
  const controller = scope.getData(ABORT_CONTROLLER_KEY) as AbortController | undefined
  return controller?.signal
}

/**
 * Abort the request.
 *
 * A guardrail calls this from a `streamChunk` handler; the provider adapter's
 * fetch aborts, the HTTP layer emits a synthetic terminal frame, and the usage
 * record is marked `terminatedByGuardrail: true`.
 * @param scope - the request scope.
 * @param reason - `client` or `guardrail`.
 */
export function abortRequest(scope: RequestScope, reason: AbortReason): void {
  const controller = scope.getData(ABORT_CONTROLLER_KEY) as AbortController | undefined
  if (controller === undefined || controller.signal.aborted) return
  controller.abort(reason)
}

/**
 * Read the reason an abort signal carries.
 * @param signal - the signal.
 * @returns the reason, or `undefined` when it is not one of ours.
 */
export function abortReasonOf(signal: AbortSignal | undefined): AbortReason | undefined {
  if (signal?.aborted !== true) return undefined
  const reason: unknown = signal.reason
  return reason === 'client' || reason === 'guardrail' ? reason : undefined
}
