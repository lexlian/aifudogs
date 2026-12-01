// SPDX-License-Identifier: Apache-2.0
/**
 * The browser console and its admin API.
 *
 * The admin API uses a dedicated key, so a data-plane virtual key never
 * implies admin access. Fields without real telemetry are `null`, so the panel
 * renders its explicit empty state rather than a fabricated number.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GatewayRuntime } from '@aifudogs/gateway-plugin'
import { targetOf } from '@aifudogs/gateway-registry'
import type { ModelRegistry } from '@aifudogs/gateway-registry'
import type { AdmissionCounters } from '../admission.ts'
import type { InFlightGate } from '../in-flight.ts'
import type { GatewayMetrics } from '../observability.ts'
import { cacheStatus } from '../observability.ts'
import type { Readiness } from '../readiness.ts'
import type { GatewayBundleReadinessStatus } from '../readiness.ts'
import type { GatewayServerOptions } from '../server.ts'
import { writeSSE, writeSSEHead } from '../sse.ts'
import { readBody, requireMethod, sendJson } from '../transport.ts'
import type { UsageCounters } from '../usage-record.ts'

/**
 * The gateway-config-bundle status projected into the console status snapshot.
 *
 * Structurally the readiness report's bundle block, with the operator-facing
 * extras the console shows (deploy environment and section states) optional so
 * an older data plane that only reports install facts still type-checks.
 */
export interface GatewayBundleStatus extends GatewayBundleReadinessStatus {
  readonly deployEnv?: 'dev' | 'test' | 'prod' | string
  readonly activeVersion?: number
  readonly sections?: Readonly<Record<string, { readonly status?: string; readonly lastError?: string }>>
  /**
   * Per-section last errors, keyed by the five bundle section
   * names (`deploymentConfig`, `accessPolicy`, `budget`, `modelRegistry`,
   * `priceCatalog`). Inherited from the readiness report; declared here so the
   * console's `controlPlane.gatewayConfigBundle` snapshot documents the field.
   */
  readonly sectionErrors?: Partial<Record<string, string>>
}

/** The seams the console routes are composed with. */
export interface AdminRouteDeps {
  readonly readiness: Readiness
  readonly inFlightGate: InFlightGate
  readonly metrics: GatewayMetrics
  readonly registry: ModelRegistry
  readonly runtime: GatewayRuntime
  readonly cache?: GatewayServerOptions['cache']
  readonly auditStatus?: GatewayServerOptions['auditStatus']
  readonly policyPosture?: GatewayServerOptions['policyPosture']
  /** The active signed gateway bundle's status; absent keeps today's snapshot. */
  readonly bundleStatus?: () => GatewayBundleStatus
  /** The admin key; when absent, the API is open (bound to a local address). */
  readonly key?: string
  /** The factory's uptime clock, distinct from a request's latency clock. */
  readonly instanceStartedAt: number
  readonly admission: AdmissionCounters
  readonly usage: UsageCounters
}

/** Build the console handlers and the status snapshot. */
export function createAdminRoutes(deps: AdminRouteDeps): {
  status: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  events: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  cacheLint: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  cacheEconomics: (req: IncomingMessage, res: ServerResponse) => void
} {
  const { readiness, inFlightGate, metrics, registry, runtime, cache } = deps

  /** Whether the console API is authorized. */
  const consoleAuthorized = (req: IncomingMessage): boolean => {
    if (deps.key === undefined || deps.key.length === 0) return true
    const header = req.headers.authorization
    const raw = Array.isArray(header) ? header[0] : header
    if (raw === `Bearer ${deps.key}`) return true
    const url = new URL(req.url ?? '/', 'http://localhost')
    return url.searchParams.get('key') === deps.key
  }

  /**
   * The console's snapshot. Fields without real telemetry are `null`, so
   * the panel renders its explicit empty state rather than a fabricated
   * number.
   */
  const statusSnapshot = async (): Promise<Record<string, unknown>> => {
    const report = await readiness.report()
    const usage = deps.usage
    // The bundle report is additive: when no data plane follows a control
    // plane the snapshot keeps its original shape and panel keys.
    const bundle = deps.bundleStatus?.()
    // the publisher counters can be read from an async source (an anchor
    // store), so the snapshot awaits them rather than requiring a sync seam.
    const auditStatus = deps.auditStatus === undefined ? undefined : await deps.auditStatus()
    return {
      controlPlane: {
        mode: 'standalone',
        bundleVersion: registry.generation,
        stateStoreOk: report.ready || report.status !== 'state-store',
        uptimeSec: Math.round((Date.now() - deps.instanceStartedAt) / 1_000),
        ...(bundle === undefined ? {} : { gatewayConfigBundle: bundle }),
      },
      fleet: {
        instances: 1,
        ready: report.ready,
        draining: readiness.isDraining,
        inFlight: inFlightGate.inFlight,
      },
      audit: {
        rows: usage.records,
        ...(auditStatus ?? {
          verified: null, checkedAt: null, chainHead: null,
          chainId: null, ledgerId: null, head: null, unanchored: null,
          lastUndurableHead: null, lastUndurableHeadReason: 'no audit status is wired',
          anchors: { count: 0, latest: null },
          backlogRecords: 0, backlogBytes: 0, dropped: 0,
        }),
        lastCheckpointAgeSec: null,
      },
      usage: { records: usage.records, requests: deps.admission.requests, failures: deps.admission.failures },
      // Real configuration and runtime facts. Health/latency/cost telemetry
      // that the gateway does not collect yet stays null, so the panel
      // shows its empty state rather than a fabricated number.
      providers: registry.all.map((model) => {
        const target = targetOf(model)
        return {
          name: model.id,
          provider: target?.provider ?? 'aifudogs',
          region: target?.region ?? null,
          reachable: null,
          p50Ms: null,
          errorRate: null,
        }
      }),
      policy: {
        // Once a signed bundle is installed its version is the authority;
        // without one the registry generation keeps the existing panel value.
        activeVersion: bundle?.appliedVersion ?? registry.generation,
        signed: false,
        posture: deps.policyPosture ?? null,
        drift: null,
      },
      plugins: {
        inventory: [...new Set(runtime.ordering().map(entry => entry.plugin))],
        active: runtime.ordering().length,
        degraded: runtime.pluginFailureCount > 0,
        // D60/D-C09-4: the runtime's own plan, so `doctor` can validate the
        // phases the gateway actually executes without composing a second
        // runtime. The status page ignores the extra field.
        plan: runtime.inventory(),
      },
      guardrails: {
        ...(metrics.guardrailSnapshot() ?? {
          // No metric was observed: "not measured", never a fabricated zero.
          decided: null,
          blocked: null,
          revised: null,
          degraded: null,
          bySurface: {},
          byRule: {},
        }),
        terminated: usage.guardrailTerminations,
      },
      spend: null,
      cache: {
        // L0 is measured per provider call, not per token: `hits` is how many
        // calls the provider reported a cache read for. `inputTokens` and
        // `cachedTokens` keep the token view, which is what the provider
        // actually billed. A gateway (L1) hit made no provider call, so it
        // counts as neither.
        L0: {
          ...cacheStatus(usage.l0Hits, usage.l0Misses),
          inputTokens: usage.inputTokens,
          cachedTokens: usage.cacheReadTokens,
        },
        // D-C5: L1 is a gateway measurement, so it is only reported when
        // the layer is enabled. `enabled: false` is a fact, not an empty
        // panel, and a null ratio means "no observation yet".
        L1: cache?.l1?.enabled !== true
          ? { enabled: false, ...cacheStatus(null, null) }
          : {
            enabled: true,
            ...(cache.stats === undefined
              ? cacheStatus(null, null)
              : (() => {
                const stats = cache.stats()
                return {
                  ...cacheStatus(stats.hits, stats.misses),
                  entries: stats.entries,
                  bytes: stats.bytes,
                }
              })()),
          },
      },
    }
  }

  const status = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!requireMethod(req, res, ['GET', 'HEAD'])) return
    if (!consoleAuthorized(req)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'the console key is missing or invalid' } })
      return
    }
    sendJson(res, 200, await statusSnapshot())
  }

  const events = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!requireMethod(req, res, ['GET'])) return
    if (!consoleAuthorized(req)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'the console key is missing or invalid' } })
      return
    }
    writeSSEHead(res)
    const send = async (): Promise<void> => {
      if (res.writableEnded || res.destroyed) return
      const snapshot = await statusSnapshot()
      await writeSSE(res, `data: ${JSON.stringify(snapshot)}\n\n`)
    }
    await send()
    const timer = setInterval(() => { void send() }, 1_000)
    res.on('close', () => clearInterval(timer))
  }

  /** The admin cache surface: the same linter and advisor the CLI calls. */
  const cacheLint = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!requireMethod(req, res, ['POST'])) return
    if (!consoleAuthorized(req)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'the console key is missing or invalid' } })
      return
    }
    if (cache?.api === undefined) {
      sendJson(res, 501, { error: { code: 'unavailable', message: 'the cache lint surface is not configured' } })
      return
    }
    let text: string
    try {
      const raw = await readBody(req, 1_048_576)
      const parsed = JSON.parse(raw) as { text?: unknown }
      text = typeof parsed.text === 'string' ? parsed.text : ''
    } catch {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'the body must be {"text": "..."}' } })
      return
    }
    if (text.length === 0) {
      sendJson(res, 400, { error: { code: 'invalid_request', message: 'the body carries no text to lint' } })
      return
    }
    sendJson(res, 200, cache.api.lint(text))
  }

  const cacheEconomics = (req: IncomingMessage, res: ServerResponse): void => {
    if (!requireMethod(req, res, ['GET', 'HEAD'])) return
    if (!consoleAuthorized(req)) {
      sendJson(res, 401, { error: { code: 'unauthorized', message: 'the console key is missing or invalid' } })
      return
    }
    if (cache?.api === undefined) {
      sendJson(res, 501, { error: { code: 'unavailable', message: 'the cache economics surface is not configured' } })
      return
    }
    const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '')
    const model = query.get('model') ?? ''
    const prefixTokens = Number(query.get('prefixTokens') ?? '10000')
    const calls = Number(query.get('calls') ?? '5')
    if (model.length === 0 || !Number.isInteger(prefixTokens) || prefixTokens < 0 || !Number.isInteger(calls) || calls < 1) {
      sendJson(res, 400, {
        error: {
          code: 'invalid_request',
          message: 'the query needs model, a non-negative integer prefixTokens, and a calls count of at least 1',
        },
      })
      return
    }
    try {
      sendJson(res, 200, cache.api.economics({ model, prefixTokens, calls }))
    } catch (error) {
      sendJson(res, 400, {
        error: { code: 'invalid_request', message: error instanceof Error ? error.message : 'the model cannot be priced' },
      })
    }
  }

  return { status, events, cacheLint, cacheEconomics }
}
