// SPDX-License-Identifier: Apache-2.0
/**
 * The window-option validation and hour-bucket lifecycle of the data-plane
 * metric producer.
 *
 * Both are defensive paths on the public `GatewayMetrics` seam. A bad window
 * option must fail loudly at construction with the offending value, and a
 * folded hour must be published one final time before it leaves memory — a
 * silent drop would lose the last partial hour from the control-plane ledger.
 * The clock is injected throughout, so no test waits on real time.
 */

import { describe, expect, it } from 'vitest'
import { GatewayMetrics } from '@aifudogs/gateway-http'

const STARTED_AT = new Date('2026-11-18T09:00:00.000Z')
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
/** An hour-aligned clock base keeps the minute and hour indices unambiguous. */
const BASE = Math.floor(Date.parse('2026-11-18T00:00:00.000Z') / HOUR_MS) * HOUR_MS

const count = (entered: number, refused = 0, faults = 0) => ({ entered, refused, faults })
const hourRow = (hourOffset: number, phases: Readonly<Record<string, ReturnType<typeof count>>>) => ({
  hourStart: new Date(BASE + hourOffset * HOUR_MS).toISOString(),
  phases,
})

type MetricsOptions = NonNullable<ConstructorParameters<typeof GatewayMetrics>[1]>

describe('window option validation', () => {
  const invalidCases: readonly (readonly [string, MetricsOptions, string])[] = [
    ['windowSeconds', { windowSeconds: 0 }, 'aifudogs: windowSeconds must be a positive integer, got 0'],
    ['windowSeconds', { windowSeconds: -1 }, 'aifudogs: windowSeconds must be a positive integer, got -1'],
    ['windowSeconds', { windowSeconds: 1.5 }, 'aifudogs: windowSeconds must be a positive integer, got 1.5'],
    ['windowSeconds', { windowSeconds: Number.NaN }, 'aifudogs: windowSeconds must be a positive integer, got NaN'],
    ['minuteBuckets', { minuteBuckets: 0 }, 'aifudogs: minuteBuckets must be a positive integer, got 0'],
    ['minuteBuckets', { minuteBuckets: -3 }, 'aifudogs: minuteBuckets must be a positive integer, got -3'],
    ['minuteBuckets', { minuteBuckets: 0.5 }, 'aifudogs: minuteBuckets must be a positive integer, got 0.5'],
    ['hourBuckets', { hourBuckets: 0 }, 'aifudogs: hourBuckets must be a positive integer, got 0'],
    ['hourBuckets', { hourBuckets: -2 }, 'aifudogs: hourBuckets must be a positive integer, got -2'],
    ['hourBuckets', { hourBuckets: 2.25 }, 'aifudogs: hourBuckets must be a positive integer, got 2.25'],
  ]

  it.each(invalidCases)('rejects an invalid %s with its exact message', (_option, options, message) => {
    expect(() => new GatewayMetrics(undefined, options)).toThrow(new Error(message))
  })

  it('accepts the smallest valid option values', () => {
    const metrics = new GatewayMetrics(undefined, {
      windowSeconds: 1,
      minuteBuckets: 1,
      hourBuckets: 1,
    })
    expect(metrics.telemetrySnapshot(STARTED_AT).retention).toEqual({ minuteBuckets: 1, hourBuckets: 1 })
    expect(metrics.telemetrySnapshot(STARTED_AT).windowSeconds).toBe(1)
  })
})

describe('hour bucket lifecycle', () => {
  it('publishes a folded hour once more before pruning it from memory', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, {
      now: () => now,
      minuteBuckets: 1,
      hourBuckets: 2,
    })
    metrics.phaseEntered('auth') // minute m+0, hour 0
    now += MINUTE_MS
    metrics.phaseEntered('auth') // minute m+1 folds m+0 into hour 0
    now += MINUTE_MS
    metrics.phaseEntered('route') // minute m+2 folds m+1 into the same hour bucket

    // Two aged minutes folded into the same hour; the running row is published.
    expect(metrics.retiredHours()).toEqual([hourRow(0, { auth: count(2) })])
    // 1d sees the folded hour and the still-open minute of the current hour.
    expect(metrics.telemetrySnapshot(STARTED_AT).windows['1d']).toEqual({ auth: count(2), route: count(1) })

    // Advance two hours: with hourBuckets=2 the oldest kept hour is 1, so hour 0
    // must be published one final time and then dropped from memory.
    now += 2 * HOUR_MS
    metrics.phaseEntered('route') // the rollover folds minute m+2, then prunes hour 0

    // The final publish carries the hour's complete tally (an upsert, so a
    // repeated row is harmless) rather than the earlier partial one.
    expect(metrics.retiredHours()).toEqual([hourRow(0, { auth: count(2), route: count(1) })])
    // The pruned hour is gone even though it is still inside the 24h range;
    // the current open minute remains.
    expect(metrics.telemetrySnapshot(STARTED_AT).windows['1d']).toEqual({ route: count(1) })
  })

  it('keeps an in-memory hour out of 1d while it is still inside 1w', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 2 })
    metrics.phaseEntered('auth')
    now += 2 * MINUTE_MS
    metrics.phaseEntered('route') // folds hour 0 into the in-memory hour buckets
    now += 24 * HOUR_MS // hour 24: hour 0 is older than the 1d window but not 1w

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.windows['1d']).toEqual({})
    expect(snapshot.windows['1w']).toEqual({ auth: count(1), route: count(1) })
  })

  it('ignores hour rows whose start is not a date', () => {
    const now = BASE + 3 * HOUR_MS
    const metrics = new GatewayMetrics(undefined, { now: () => now })
    metrics.setHourRows([
      { hourStart: 'not-a-date', phases: { auth: count(9) } },
      hourRow(2, { route: count(3) }),
    ])

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    // The unplaceable row is skipped, not counted as a measured zero or a row.
    expect(snapshot.windows['1d']).toEqual({ route: count(3) })
    expect(snapshot.windows['1w']).toEqual({ route: count(3) })
  })
})

describe('minute ring larger than an hour', () => {
  it('folds a completed hour that is still inside the ring into every spanning window', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 120 })
    metrics.phaseEntered('auth') // minute 0, hour 0
    metrics.observedL1Lookup('hit')

    now += HOUR_MS // minute 60: minute 0 is inside the 120-minute ring
    const first = metrics.telemetrySnapshot(STARTED_AT)
    // Its hour is complete, so both the phase and the KPI counters must have
    // been folded into hour 0 rather than silently skipped.
    expect(first.windows['1h']).toEqual({ auth: count(1) })
    expect(first.windows['1d']).toEqual({ auth: count(1) })
    expect(first.windows['1w']).toEqual({ auth: count(1) })
    expect(first.windowsCache['1d'].l1.hits).toBe(1)

    now += HOUR_MS // minute 120: a repeat rollover must not fold the hour again
    const second = metrics.telemetrySnapshot(STARTED_AT)
    expect(second.windows['1d']).toEqual({ auth: count(1) })
    expect(second.windows['1w']).toEqual({ auth: count(1) })
    expect(second.windowsCache['1d'].l1.hits).toBe(1)
  })

  it('keeps the default 60-minute ring folding a completed hour exactly once', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now })
    metrics.phaseEntered('auth') // minute 0, hour 0

    now += HOUR_MS
    expect(metrics.telemetrySnapshot(STARTED_AT).windows['1d']).toEqual({ auth: count(1) })

    now += HOUR_MS
    expect(metrics.telemetrySnapshot(STARTED_AT).windows['1d']).toEqual({ auth: count(1) })
  })
})

describe('defensive metric inputs', () => {
  it('names an empty refusal reason "unknown" in both the series and the breakdown', () => {
    const metrics = new GatewayMetrics()
    metrics.phaseRefused('auth', '')

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.phases.auth?.byReason).toEqual({ unknown: 1 })
    expect(metrics.registry.samples()).toContainEqual(expect.objectContaining({
      name: 'gateway_phase_refusal_total',
      labels: { phase: 'auth', reason: 'unknown' },
      value: 1,
    }))
  })

  it('drops negative latency observations instead of recording them', () => {
    const metrics = new GatewayMetrics()
    metrics.observedPhase('route', 'ok', -1, 'req-1')
    metrics.observedUpstreamLatency(-1)
    metrics.observedDuration(-1)
    metrics.observedTtft(-1)
    metrics.observedItl(-1)
    metrics.observedChunkOverhead(-1)

    // No series exists for a value that was never a real observation.
    expect(metrics.registry.samples()).toEqual([])
  })

  it('ignores a gateway-latency settlement with no request id', () => {
    const metrics = new GatewayMetrics()
    metrics.observedGatewayLatency()
    metrics.observedGatewayLatency('req-with-no-self-time')

    expect(metrics.registry.samples()).toEqual([])
  })
})
