// SPDX-License-Identifier: Apache-2.0
/**
 * Regression coverage for the remaining defensive seams of the data-plane
 * metric producer (the floor recorded in `config/gates/coverage-thresholds.json`).
 *
 * Every case drives a public `GatewayMetrics` method and asserts an observable
 * result — a published hour row, a named window, a registry sample or a typed
 * telemetry field. The clock is injected throughout, so no test waits on real
 * time; these cases cover conditions the window-lifecycle spec does not.
 */

import { describe, expect, it } from 'vitest'
import { GatewayMetrics, MetricRegistry } from '@aifudogs/gateway-http'

const STARTED_AT = new Date('2026-11-18T09:00:00.000Z')
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
/** An hour-aligned clock base keeps the minute and hour indices unambiguous. */
const BASE = Math.floor(Date.parse('2026-11-18T00:00:00.000Z') / HOUR_MS) * HOUR_MS

const count = (entered: number, refused = 0, faults = 0) => ({ entered, refused, faults })
const hourStart = (hourOffset: number) => new Date(BASE + hourOffset * HOUR_MS).toISOString()

describe('hour-row KPI lifecycle', () => {
  it('folds minute KPIs into an hour row and keeps them when that row is republished', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 1 })

    metrics.phaseEntered('auth')
    metrics.observedL1Lookup('hit') // the only minute-KPI producer on this path
    now += MINUTE_MS
    metrics.phaseEntered('route') // folds minute 0: KPI moves into the hour row
    now += MINUTE_MS
    metrics.phaseEntered('route') // folds minute 1: the observed row is merged again

    const rows = metrics.retiredHours()
    expect(rows).toHaveLength(1)
    expect(rows[0]?.phases).toEqual({ auth: count(1), route: count(1) })
    expect(rows[0]?.kpis).toEqual({
      cache: { hits: 0, misses: 0, l1Hits: 1, l1Misses: 0 },
      compression: { requests: 0, applied: 0, skipped: 0, degraded: 0, tokensBefore: 0, tokensAfter: 0 },
    })
  })

  it('rebuilds the open hour from minutes inside it, excluding a stale minute', () => {
    let now = BASE
    // The earlier hour's minute is folded out of the ring on rollover, so the
    // open row must be built from the current hour only.
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 120 })
    metrics.phaseEntered('auth')
    metrics.observedL1Lookup('hit')

    now = BASE + HOUR_MS // hour 1, minute 60
    // Before the rollover the ring still holds hour 0's minute; the open row is
    // undefined because no minute belongs to the current hour.
    expect(metrics.openHourRow()).toBeUndefined()
    metrics.phaseEntered('route')

    const open = metrics.openHourRow()
    expect(open?.hourStart).toBe(hourStart(1))
    expect(open?.phases).toEqual({ route: count(1) })
    expect(open?.kpis).toBeUndefined()
  })

  it('folds a completed hour still inside the ring into the 1d and 1w windows', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 120 })
    metrics.phaseEntered('auth')
    metrics.observedL1Lookup('hit')

    now = BASE + HOUR_MS // hour 1; minute 0 is still in the ring, but hour 0 is done
    const snapshot = metrics.telemetrySnapshot(STARTED_AT)

    // The completed hour's minute is folded into its hour bucket rather than
    // skipped; the still-open current hour contributes nothing.
    expect(snapshot.windows['1d']).toEqual({ auth: count(1) })
    expect(snapshot.windows['1w']).toEqual({ auth: count(1) })
    expect(snapshot.windowsCache['1d'].l1?.status).toBe('observed')
    expect(snapshot.windowsCache['1d'].l1?.hits).toBe(1)
    expect(snapshot.trend['1d'].at(-2)).toEqual({
      at: new Date(BASE).toISOString(),
      admitted: 1,
      refused: 0,
    })
    expect(snapshot.trend['1d'].at(-1)).toEqual({
      at: new Date(BASE + HOUR_MS).toISOString(),
      admitted: 0,
      refused: 0,
    })
  })

  it('reads a restored hour that carries only one KPI family', () => {
    const now = BASE + HOUR_MS
    const metrics = new GatewayMetrics(undefined, {
      now: () => now,
      hourRows: [
        {
          hourStart: hourStart(0),
          phases: { auth: count(2) },
          kpis: { cache: { hits: 3, misses: 1, l1Hits: 0, l1Misses: 0 } },
        },
        {
          hourStart: hourStart(-1),
          phases: { route: count(3) },
          kpis: {
            compression: {
              requests: 2, applied: 1, skipped: 0, degraded: 0, tokensBefore: 100, tokensAfter: 40,
            },
          },
        },
      ],
    })

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.windows['1d'].auth).toEqual(count(2))
    expect(snapshot.windows['1d'].route).toEqual(count(3))
    expect(snapshot.windowsCache['1d'].hits).toBe(3)
    expect(snapshot.windowsCompression['1d']).toMatchObject({
      requests: 2, applied: 1, tokensBefore: 100, tokensAfter: 40,
    })
  })
})

describe('the settled-request counters behind the panels', () => {
  it('reduces provider cache, L1 lookups and compression facts into one snapshot', () => {
    const metrics = new GatewayMetrics()
    const base = { tenant: 'acme', model: 'chat-2026-00', usage: { inputTokens: 4, outputTokens: 2 } }

    // L0: a provider that reports a cache read is a hit, one that reports none
    // is a miss — the ratio the console draws comes from these two counters.
    metrics.usage({ ...base, usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 9 } })
    metrics.usage(base)
    // L1 lookups have their own counter: a gateway hit carries no provider
    // cache-read tokens, so it must not be folded into the L0 ratio.
    metrics.observedL1Lookup('hit')
    metrics.observedL1Lookup('miss')
    // Compression: applied, skipped and degraded all reach the panel, with the
    // live-zone token estimates on their own before/after counters.
    metrics.usage({
      ...base,
      compression: { applied: true, stage: 'deterministic', tokensBefore: 100, tokensAfter: 40 },
    })
    metrics.usage({
      ...base,
      compression: { applied: false, stage: 'deterministic', tokensBefore: 20, tokensAfter: 20 },
    })
    metrics.usage({
      ...base,
      compression: { applied: false, degraded: true, stage: 'deterministic', tokensBefore: 10, tokensAfter: 10 },
    })

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.cache).toMatchObject({ hits: 1, misses: 4 })
    expect(snapshot.cache.l1).toMatchObject({ hits: 1, misses: 1 })
    expect(snapshot.compression).toMatchObject({
      requests: 3,
      applied: 1,
      skipped: 1,
      degraded: 1,
      tokensBefore: 130,
      tokensAfter: 70,
    })
    // The ratio is derived from the same registry the scrape renders.
    expect(snapshot.compression.savedRatio).toBeCloseTo(60 / 130)
  })
})

describe('defensive counters and observations', () => {
  it('counts a failed budget-snapshot load and a failed policy verification', () => {
    const metrics = new GatewayMetrics()
    metrics.budgetSnapshotFailed()
    metrics.budgetSnapshotFailed()
    metrics.policyVerificationFailed()

    const samples = metrics.registry.samples()
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_budget_snapshot_failures_total', labels: {}, value: 2,
    }))
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_policy_verification_failures_total', labels: {}, value: 1,
    }))
  })

  it('ignores zero-count deferred-writer drops but records positive ones', () => {
    const metrics = new GatewayMetrics()
    metrics.recordAuditDropped(0)
    metrics.recordAuditDropped(4)
    metrics.recordCacheDropped(0)
    metrics.recordCacheDropped(3)

    const samples = metrics.registry.samples()
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_audit_dropped_records_total', labels: {}, value: 4,
    }))
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_cache_dropped_records_total', labels: {}, value: 3,
    }))
  })

  it('defaults one dropped log record and one sink failure but refuses a zero count', () => {
    const metrics = new GatewayMetrics()
    metrics.logDropped('stdout', 'queue-full') // the count defaults to one
    metrics.logDropped('stdout', 'shutdown', 0) // an explicit zero is not an observation
    metrics.logDropped('stderr', 'queue-full', 3)
    metrics.logSinkError('stdout') // the count defaults to one
    metrics.logSinkError('stderr', 0)
    metrics.logSinkError('stderr', 2)

    const samples = metrics.registry.samples()
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_log_dropped_total', labels: { sink: 'stdout', reason: 'queue-full' }, value: 1,
    }))
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_log_dropped_total', labels: { sink: 'stderr', reason: 'queue-full' }, value: 3,
    }))
    expect(samples.some(sample => sample.labels.reason === 'shutdown')).toBe(false)
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_log_sink_errors_total', labels: { sink: 'stdout' }, value: 1,
    }))
    expect(samples).toContainEqual(expect.objectContaining({
      name: 'gateway_log_sink_errors_total', labels: { sink: 'stderr' }, value: 2,
    }))
  })

  it('drops a negative log-flush duration but records a real one', () => {
    const metrics = new GatewayMetrics()
    metrics.logFlush('stdout', -5)
    expect(metrics.registry.samples().filter(sample => sample.name === 'gateway_log_flush_ms')).toEqual([])

    metrics.logFlush('stdout', 12)
    expect(metrics.registry.samples()).toContainEqual(expect.objectContaining({
      name: 'gateway_log_flush_ms', type: 'histogram', labels: { sink: 'stdout' }, count: 1, sum: 12,
    }))
  })
})

describe('telemetry reduction of unusual registry samples', () => {
  it('names an unlabelled counter series "unknown" instead of dropping it', () => {
    const registry = new MetricRegistry()
    registry.counter('gateway_phase_entered_total', 'phase enters').inc({})
    registry.counter('gateway_phase_refusal_total', 'phase refusals').inc({})
    registry.counter('gateway_provider_error_total', 'provider errors').inc({})
    registry.counter('gateway_plugin_error_total', 'plugin errors').inc({})
    const metrics = new GatewayMetrics(registry)

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.phases.unknown).toMatchObject({ entered: 1, refused: 1, faults: 1 })
    expect(snapshot.phases.unknown?.byReason).toEqual({ unknown: 1 })
    expect(snapshot.providers).toEqual({ unknown: 1 })
    expect(snapshot.plugins).toEqual({ failures: 1 })
  })

  it('ignores unknown compression outcomes and sides but keeps the first p50 bucket', () => {
    const registry = new MetricRegistry()
    const compression = registry.counter('gateway_compression_total', 'compression')
    compression.inc({ outcome: 'other' }, 5)
    compression.inc({}, 2) // no outcome: not a measured compression request
    registry.counter('gateway_compression_tokens_total', 'tokens').inc({ side: 'other' }, 9)

    const hits = registry.counter('gateway_cache_hits_total', 'hits')
    hits.inc({}) // no layer: the L0 family
    hits.inc({ layer: 'L1' }, 4) // L1 lives under `cache.l1`, not the L0 ratio
    const misses = registry.counter('gateway_cache_misses_total', 'misses')
    misses.inc({})
    misses.inc({ layer: 'L2' }, 2)
    const l1 = registry.counter('gateway_cache_l1_lookup_total', 'l1 lookups')
    l1.inc({ result: 'hit' }, 2)
    l1.inc({ result: 'miss' }, 3)

    const duration = registry.histogram('gateway_request_duration_ms', 'duration', [10, 100])
    duration.observe(5, { route: 'a' })
    duration.observe(50, { route: 'b' })
    const metrics = new GatewayMetrics(registry)

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.compression).toMatchObject({
      requests: 5, applied: 0, skipped: 0, degraded: 0, tokensBefore: 0, tokensAfter: 0, savedRatio: null,
    })
    expect(snapshot.cache).toMatchObject({ hits: 1, misses: 1 })
    expect(snapshot.cache.l1).toMatchObject({ hits: 2, misses: 3, hitRatio: 0.4 })
    expect(snapshot.latency).toEqual({ p50Ms: 10, samples: 2 })
  })
})
