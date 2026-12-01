// SPDX-License-Identifier: Apache-2.0
/**
 * Liveness, readiness, drain and the Prometheus scrape.
 *
 * These routes are not data-plane requests: they reach no model and are never
 * admitted, so a `/healthz` answer does not depend on the identity seam. The
 * drain route shares the exact function the CLI's signal handler calls, so
 * `SIGTERM` and `/drain` cannot take two different shutdown paths
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { InFlightGate } from '../in-flight.ts'
import type { GatewayMetrics } from '../observability.ts'
import type { Readiness } from '../readiness.ts'
import { requireMethod, sendJson } from '../transport.ts'
import type { DrainResult } from '../in-flight.ts'

/** The seams the health routes are composed with. */
export interface HealthRouteDeps {
  readonly readiness: Readiness
  readonly inFlightGate: InFlightGate
  readonly metrics: GatewayMetrics
  readonly runtime: GatewayRuntime
  readonly drainGraceMs: number
  readonly drain: (graceMs?: number) => Promise<DrainResult>
  readonly onScrape?: () => void
}

/** Build the health, drain and metrics handlers. */
export function createHealthRoutes(deps: HealthRouteDeps): {
  healthz: (req: IncomingMessage, res: ServerResponse) => void
  readyz: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  drain: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  metrics: (req: IncomingMessage, res: ServerResponse) => void
} {
  const { readiness, inFlightGate, metrics, runtime } = deps

  const healthz = (req: IncomingMessage, res: ServerResponse): void => {
    if (!requireMethod(req, res, ['GET', 'HEAD'])) return
    sendJson(res, 200, { status: 'ok' })
  }

  const readyz = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!requireMethod(req, res, ['GET', 'HEAD'])) return
    const report = await readiness.report()
    sendJson(res, report.ready ? 200 : 503, report)
  }

  /**
   * Flip readiness and wait for the in-flight requests.
   *
   * `SIGTERM` and `/drain` share this, so the CLI cannot take a shutdown
   * path that skips the wait the HTTP route performs.
   */
  const drainRoute = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!requireMethod(req, res, ['POST'])) return
    const result = await deps.drain()
    sendJson(res, result.drained ? 200 : 503, {
      status: result.drained ? 'drained' : 'draining',
      inFlight: result.inFlight,
      waitedMs: Math.round(result.waitedMs),
      graceMs: deps.drainGraceMs,
    })
  }

  const scrape = (req: IncomingMessage, res: ServerResponse): void => {
    if (!requireMethod(req, res, ['GET', 'HEAD'])) return
    deps.onScrape?.()
    // The six legacy counters are gone; every series here is
    // named in the design, so a dashboard written from it reads
    // what this process actually emits.
    metrics.setInFlight(inFlightGate.inFlight)
    for (const plugin of new Set(runtime.ordering().map(entry => entry.plugin))) {
      metrics.pluginDegradedAllowed(plugin, runtime.failureModeAllowed(plugin))
    }
    res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' })
    res.end(metrics.render())
  }

  return { healthz, readyz, drain: drainRoute, metrics: scrape }
}
