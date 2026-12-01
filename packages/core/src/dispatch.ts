// SPDX-License-Identifier: Apache-2.0
/**
 * The provider dispatch seam (D68).
 *
 * A dispatch takes a canonical request and yields canonical chunks, so the
 * gateway's own pipeline never sees a provider's wire shape. The seam lives in
 * `core` because both ends already depend on it: the HTTP server consumes it,
 * the provider adapter implements it, and the composition root passes one for
 * the other. Declaring it twice left the two copies agreeing only structurally.
 */

import type { GatewayRequest, StreamChunk } from './types.ts'

/**
 * The minimum a dispatch needs from the request scope.
 *
 * A real request scope carries far more (tenant, principal, cache facts), but
 * a dispatcher must not depend on that: it is handed the whole scope where one
 * exists and only these facts in a unit test.
 */
export interface DispatchScope {
  /** The request id the adapter attributes an upstream failure to. */
  readonly requestId: string
}

/**
 * The canonical dispatch signature.
 *
 * The scope is a type parameter rather than a fixed `RequestScope`: under
 * `strictFunctionTypes` a function that accepts the richer scope is assignable
 * to the minimal one, but not the reverse, so the HTTP layer names its full
 * scope (`UpstreamDispatch<RequestScope>`) and the adapter names the minimum.
 */
export type UpstreamDispatch<S extends DispatchScope = DispatchScope> = (
  request: GatewayRequest,
  scope: S,
  signal?: AbortSignal,
) => AsyncIterable<StreamChunk>
