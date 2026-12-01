// SPDX-License-Identifier: Apache-2.0
/**
 * The `streamChunk` surface's accounting (D-C10-8).
 *
 * `streamChunk` is not a scoped phase: it is a per-delta contribution, so it
 * never runs through `GatewayRuntime.run()` and the runtime's `onPhase`
 * observer never sees it. Without this wrapper the console's node has a
 * lifetime `entered` of zero, so `gateView()` can only ever render
 * "not reported" — a hollow node that no amount of traffic fills.
 *
 * The counting rules mirror the phase path:
 *
 * - `entered` is bumped once per request that reaches the surface with at
 *   least one contributed inspector. The phase path counts at entry, before a
 *   handler runs, so a request whose inspector then throws is still a request
 *   that reached the gate. A request with **no** inspector is never counted: a
 *   surface nobody contributes to has no gate to measure, and counting it
 *   would fabricate a denominator.
 * - A `block` verdict is the surface's refusal, under the code the client's
 *   terminal frame carries (`content_blocked`). It is counted once per
 *   request, at the inspector that blocked, before `runChunkWaterfall` throws
 *   its `ChunkAbort`.
 * - A throwing inspector is **not** counted here. The route's `onFailure`
 *   callback already reports it through `GatewayMetrics.pluginFailed()`,
 *   which bumps the surface's faults and, for `fail-closed`, its refusal.
 *
 * The wrapper also owns the per-chunk cost histogram, because it is the one
 * place both routes pass through: `gateway_chunk_overhead_ms` must measure the
 * gateway's own inspection cost, not the upstream wait the iterator covers.
 */

import type { ChunkInspector } from '@aifudogs/gateway-plugin'
import type { GatewayMetrics } from './observability.ts'

/** The refusal code a blocked delta reaches the client with. */
export const CHUNK_BLOCKED_CODE = 'content_blocked'

/**
 * Wrap one request's contributed inspectors for the chunk surface.
 *
 * The inspectors keep their count, order, names and failure policies; the
 * returned functions add the surface accounting and the cost histogram around
 * the contributed `inspect`. The wrapper counts the request as entered **when
 * this function is called**, which is the point the route commits to running
 * the waterfall.
 *
 * Spreading the contributed inspector is deliberate: a previous per-route
 * wrapper rebuilt `{ name, inspect }` and silently dropped `policy`, so a
 * `fail-open` chunk inspector ran `fail-closed` on the chat route.
 *
 * @param metrics - the request's metrics.
 * @param inspectors - the contributed inspectors, in the runtime's canonical order.
 * @returns the wrapped inspectors; the same empty array when nothing was contributed.
 */
export function countedChunkInspectors(
  metrics: GatewayMetrics,
  inspectors: readonly ChunkInspector[],
): readonly ChunkInspector[] {
  if (inspectors.length === 0) return inspectors
  metrics.phaseEntered('streamChunk')
  let blocked = false
  return inspectors.map(inspector => ({
    ...inspector,
    async inspect(chunk, scope) {
      const started = performance.now()
      try {
        const verdict = await inspector.inspect(chunk, scope)
        if (verdict.action === 'block' && !blocked) {
          blocked = true
          metrics.phaseRefused('streamChunk', CHUNK_BLOCKED_CODE)
        }
        return verdict
      } finally {
        metrics.observedChunkOverhead(performance.now() - started)
      }
    },
  }))
}
