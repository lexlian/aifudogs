// SPDX-License-Identifier: Apache-2.0
/**
 * The console-facing telemetry reduction ().
 *
 * The Overview reads one object per snapshot. These tests fix what each field
 * means: a refusal belongs to the phase that refused, a p50 is a bucket bound,
 * and a cache ratio with no observations is `null` rather than zero — the panel
 * names the absence instead of drawing a number nobody measured.
 */

import { describe, expect, it } from 'vitest'
import { GatewayMetrics } from '@aifudogs/gateway-http'

const STARTED_AT = new Date('2026-11-12T09:00:00.000Z')

describe('the data plane telemetry snapshot', () => {
  it('counts refusals at the phase that refused and failures by provider', () => {
    const metrics = new GatewayMetrics()
    metrics.pluginFailed({
      plugin: 'budget',
      phase: 'budget',
      policy: 'fail-closed',
      requestId: 'req-1',
      error: Object.assign(new Error('over'), { code: 'budget_exceeded', details: { scope: 'node' } }),
      at: STARTED_AT.toISOString(),
    })
    metrics.pluginFailed({
      plugin: 'budget',
      phase: 'budget',
      policy: 'fail-closed',
      requestId: 'req-2',
      error: Object.assign(new Error('over'), { code: 'budget_exceeded' }),
      at: STARTED_AT.toISOString(),
    })
    metrics.pluginFailed({
      plugin: 'cache',
      phase: 'cacheLookup',
      policy: 'fail-open',
      requestId: 'req-3',
      error: new Error('miss'),
      at: STARTED_AT.toISOString(),
    })
    metrics.providerFailed('mock', 'upstream_timeout')
    metrics.providerFailed('mock', 'upstream_error')
    metrics.providerFailed('other', 'upstream_error')

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    // A fail-closed failure is both a refusal and a fault; a fail-open one is a
    // fault the request survived.
    expect(telemetry.phases.budget).toMatchObject({ entered: 0, refused: 2, faults: 2 })
    expect(telemetry.phases.cacheLookup).toMatchObject({ entered: 0, refused: 0, faults: 1 })
    expect(telemetry.windowSeconds).toBe(300)
    expect(telemetry.providers).toEqual({ mock: 2, other: 1 })
    // Every contained failure counts, whichever policy allowed it through.
    expect(telemetry.plugins.failures).toBe(3)
    expect(telemetry.startedAt).toBe(STARTED_AT.toISOString())
  })

  it('names the reasons a gate refused, and keeps the breakdown absent when it refused nothing', () => {
    const metrics = new GatewayMetrics()
    metrics.phaseEntered('authorize')
    metrics.phaseEntered('authorize')
    metrics.phaseEntered('authorize')
    metrics.phaseRefused('authorize', 'no_covering_grant')
    metrics.phaseRefused('authorize', 'no_covering_grant')
    metrics.phaseRefused('authorize', 'model_not_found')
    metrics.phaseEntered('upstream')

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    // The reasons are lifetime counts under the producer's own codes, so the
    // console can explain a refusal without a second endpoint. A phase with no
    // refusals carries no breakdown at all — never an empty fabricated zero.
    expect(telemetry.phases.authorize?.byReason).toEqual({
      no_covering_grant: 2,
      model_not_found: 1,
    })
    expect(telemetry.phases.upstream?.byReason).toBeUndefined()
    // The verdict window stays aggregate.
    expect(telemetry.phases.authorize?.window).toEqual({ entered: 3, refused: 3, faults: 0 })
  })

  it('counts an admission refusal at the auth gate without inventing a plugin failure', () => {
    const metrics = new GatewayMetrics()
    metrics.phaseEntered('auth')
    metrics.phaseEntered('auth')
    metrics.phaseRefused('auth', 'unauthenticated')
    metrics.phaseRefused('auth', 'unauthenticated')

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.phases.auth).toEqual({
      entered: 2,
      refused: 2,
      faults: 0,
      window: { entered: 2, refused: 2, faults: 0 },
      byReason: { unauthenticated: 2 },
    })
    // A bad credential is a decision at the gate, not a contained failure.
    expect(telemetry.plugins.failures).toBe(0)
  })

  it('counts a deliberate GatewayError as a refusal, not a contained failure', () => {
    const metrics = new GatewayMetrics()
    metrics.phaseEntered('authorize')
    metrics.pluginFailed({
      plugin: 'policy.bundle',
      phase: 'authorize',
      policy: 'fail-closed',
      requestId: 'req-1',
      deliberate: true,
      error: Object.assign(new Error('denied'), { code: 'forbidden' }),
      at: STARTED_AT.toISOString(),
    })

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.phases.authorize).toMatchObject({ entered: 1, refused: 1, faults: 0 })
    expect(telemetry.plugins.failures).toBe(0)
  })

  it('keeps the verdict window rolling while the lifetime total stays', () => {
    let now = 1_000_000
    const metrics = new GatewayMetrics(undefined, { windowSeconds: 60, now: () => now })
    metrics.phaseEntered('auth')
    metrics.phaseEntered('auth')
    metrics.phaseRefused('auth', 'unauthenticated')

    const fresh = metrics.telemetrySnapshot(STARTED_AT)
    expect(fresh.windowSeconds).toBe(60)
    expect(fresh.phases.auth).toMatchObject({
      entered: 2,
      refused: 1,
      window: { entered: 2, refused: 1, faults: 0 },
    })

    // Past the window: the verdict sees nothing, the lifetime total remains.
    now += 61_000
    const stale = metrics.telemetrySnapshot(STARTED_AT)
    expect(stale.phases.auth).toMatchObject({
      entered: 2,
      refused: 1,
      window: { entered: 0, refused: 0, faults: 0 },
    })
  })

  it('reports the p50 as a histogram bucket bound', () => {
    const metrics = new GatewayMetrics()
    metrics.observedDuration(3)
    metrics.observedDuration(4)
    // Two observations: half is one, and the first bucket that covers it is
    // `le=5` (both observations are at or below it).
    expect(metrics.telemetrySnapshot(STARTED_AT).latency).toEqual({ p50Ms: 5, samples: 2 })

    metrics.observedDuration(120)
    // Three observations: the second lands in `le=5`, so the bound is still 5.
    expect(metrics.telemetrySnapshot(STARTED_AT).latency).toEqual({ p50Ms: 5, samples: 3 })

    metrics.observedDuration(120)
    // Four observations: half is two, still `le=5`.
    expect(metrics.telemetrySnapshot(STARTED_AT).latency.p50Ms).toBe(5)
  })

  it('derives the L0 ratio from the provider usage block', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 'acme',
      model: 'mock-chat',
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 40 },
    })
    expect(metrics.telemetrySnapshot(STARTED_AT).cache).toMatchObject({ hits: 1, misses: 0, hitRatio: 1 })

    metrics.usage({
      tenant: 'acme',
      model: 'mock-chat',
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    })
    expect(metrics.telemetrySnapshot(STARTED_AT).cache).toMatchObject({ hits: 1, misses: 1, hitRatio: 0.5 })
  })

  it('reports L1 lookups when observed, and names the absence when not', () => {
    const metrics = new GatewayMetrics()
    // The L1 block is always present; a layer with no lookups says so,
    // instead of disappearing and looking like an older data plane.
    expect(metrics.telemetrySnapshot(STARTED_AT).cache.l1).toEqual({
      hits: null, misses: null, hitRatio: null, status: 'not-observed',
    })

    metrics.observedL1Lookup('hit')
    metrics.observedL1Lookup('miss')
    metrics.observedL1Lookup('miss')
    expect(metrics.telemetrySnapshot(STARTED_AT).cache.l1).toEqual({
      hits: 1, misses: 2, hitRatio: 1 / 3, status: 'observed',
    })
    // The L1 ratio is derived by the producer, never by a renderer: the
    // console can draw an L1-only KPI when L0 was idle.
    // L0 stays independent: a gateway hit carries no provider cache-read tokens.
    expect(metrics.telemetrySnapshot(STARTED_AT).cache.hitRatio).toBeNull()
    expect(metrics.render()).toContain('gateway_cache_l1_lookup_total{result="hit"} 1')
  })

  it('says the cache was not observed rather than reporting a zero ratio', () => {
    const metrics = new GatewayMetrics()
    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.cache).toEqual({
      hits: 0,
      misses: 0,
      hitRatio: null,
      status: 'not-observed',
      l1: { hits: null, misses: null, hitRatio: null, status: 'not-observed' },
    })
    expect(telemetry.latency).toEqual({ p50Ms: null, samples: 0 })
    expect(telemetry.fleet).toEqual({ instances: 1, inFlight: 0 })
    // A data plane with no compressor never observed the gate: zeros and a null
    // ratio, never a fabricated series.
    expect(telemetry.compression).toEqual({
      requests: 0,
      applied: 0,
      skipped: 0,
      degraded: 0,
      tokensBefore: 0,
      tokensAfter: 0,
      savedRatio: null,
    })
  })

  it('increments the compression counters only for requests that carry facts', () => {
    const metrics = new GatewayMetrics()
    // Three settled requests WITHOUT compression facts (e.g. before a
    // compressor was enabled) increment nothing — no fabricated zero series.
    for (let index = 0; index < 3; index++) {
      metrics.usage({
        tenant: 'acme',
        model: 'mock-chat',
        usage: { inputTokens: 10, outputTokens: 5 },
      })
    }
    expect(metrics.registry.samples().filter(sample => sample.name.startsWith('gateway_compression'))).toEqual([])

    // One request WITH facts then creates the two families.
    metrics.usage({
      tenant: 'acme',
      model: 'mock-chat',
      usage: { inputTokens: 10, outputTokens: 5 },
      compression: { applied: true, stage: 'extractive', tokensBefore: 100, tokensAfter: 60 },
    })
    const samples = metrics.registry.samples().filter(sample => sample.name.startsWith('gateway_compression'))
    expect(samples.map(sample => [sample.name, sample.labels, sample.value])).toEqual([
      ['gateway_compression_tokens_total', { side: 'after' }, 60],
      ['gateway_compression_tokens_total', { side: 'before' }, 100],
      ['gateway_compression_total', { outcome: 'applied' }, 1],
    ])
  })

  it('maps compression outcomes with degraded winning over applied', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: true, stage: 'extractive', tokensBefore: 100, tokensAfter: 60 },
    })
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: false, stage: 'extractive', tokensBefore: 80, tokensAfter: 80, reason: 'too_short' },
    })
    // A degraded pass that still flipped `applied` counts as degraded: a
    // fallback is not a saving, whatever the token estimates say.
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: true, degraded: true, stage: 'extractive', tokensBefore: 50, tokensAfter: 50, reason: 'throw' },
    })
    // A second applied pass accumulates into the same series.
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: true, stage: 'extractive', tokensBefore: 40, tokensAfter: 10 },
    })

    expect(metrics.telemetrySnapshot(STARTED_AT).compression).toEqual({
      requests: 4,
      applied: 2,
      skipped: 1,
      degraded: 1,
      tokensBefore: 270,
      tokensAfter: 200,
      savedRatio: 70 / 270,
    })
  })

  it('reports a null savedRatio until there are observed tokens, then derives it', () => {
    const metrics = new GatewayMetrics()
    expect(metrics.telemetrySnapshot(STARTED_AT).compression.savedRatio).toBeNull()

    // A request whose pass produced no before-estimate counts as a request, but
    // there is no measured baseline for a ratio — null, not zero.
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: false, stage: 'extractive', tokensBefore: 0, tokensAfter: 0 },
    })
    const unmeasured = metrics.telemetrySnapshot(STARTED_AT).compression
    expect(unmeasured.requests).toBe(1)
    expect(unmeasured.tokensBefore).toBe(0)
    expect(unmeasured.savedRatio).toBeNull()

    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: true, stage: 'extractive', tokensBefore: 200, tokensAfter: 100 },
    })
    expect(metrics.telemetrySnapshot(STARTED_AT).compression.savedRatio).toBe(0.5)
  })

  it('keeps telemetry consistent with the registry that renders /metrics', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: true, stage: 'extractive', tokensBefore: 120, tokensAfter: 30 },
    })
    metrics.usage({
      tenant: 'acme', model: 'mock-chat',
      compression: { applied: false, stage: 'extractive', tokensBefore: 80, tokensAfter: 80 },
    })

    // The exposition body is what `/metrics` serves; the snapshot is read from
    // the same registry, so both must agree on every number.
    const body = metrics.render()
    expect(body).toContain('gateway_compression_total{outcome="applied"} 1')
    expect(body).toContain('gateway_compression_total{outcome="skipped"} 1')
    expect(body).toContain('gateway_compression_tokens_total{side="before"} 200')
    expect(body).toContain('gateway_compression_tokens_total{side="after"} 110')

    const sampleValue = (name: string, labels: Record<string, string>): number =>
      metrics.registry.samples().find(sample =>
        sample.name === name && Object.entries(labels).every(([key, value]) => sample.labels[key] === value),
      )?.value ?? 0
    const before = sampleValue('gateway_compression_tokens_total', { side: 'before' })
    const after = sampleValue('gateway_compression_tokens_total', { side: 'after' })
    const requests = metrics.registry.total('gateway_compression_total')

    const compression = metrics.telemetrySnapshot(STARTED_AT).compression
    expect(compression.requests).toBe(requests)
    expect(compression.tokensBefore).toBe(before)
    expect(compression.tokensAfter).toBe(after)
    expect(compression.savedRatio).toBe((before - after) / before)
  })
})

describe('request path time windows', () => {
  const MINUTE_MS = 60_000
  const HOUR_MS = 3_600_000
  // An hour-aligned clock base keeps the minute and hour bucket boundaries
  // unambiguous when the injected clock is advanced.
  const BASE = Math.floor(Date.parse('2026-11-18T00:00:00.000Z') / HOUR_MS) * HOUR_MS

  const count = (entered: number, refused = 0, faults = 0) => ({ entered, refused, faults })
  const hourRow = (hourOffset: number, phases: Readonly<Record<string, ReturnType<typeof count>>>) => ({
    hourStart: new Date(BASE + hourOffset * HOUR_MS).toISOString(),
    phases,
  })

  it('computes 1m/5m/1h from their own minute buckets and keeps the legacy verdict window', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now })
    metrics.phaseEntered('auth') // minute 0 — outside the 5m window later on
    now += 2 * MINUTE_MS
    metrics.phaseEntered('auth') // minute 2
    metrics.phaseEntered('auth')
    now += 3 * MINUTE_MS
    metrics.phaseEntered('auth') // minute 5

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.retention).toEqual({ minuteBuckets: 60, hourBuckets: 168 })
    expect(snapshot.windowSeconds).toBe(300)
    expect(snapshot.startedAt).toBe(STARTED_AT.toISOString())
    expect(snapshot.windows['1m']).toEqual({ auth: count(1) })
    expect(snapshot.windows['5m']).toEqual({ auth: count(3) })
    expect(snapshot.windows['1h']).toEqual({ auth: count(4) })
    // The existing per-phase field still follows the configured 300s window.
    expect(snapshot.phases.auth?.window).toEqual(count(3))
  })

  it('keeps 1d and 1w at least as large as 1h for the open hour', () => {
    let now = BASE + 3 * HOUR_MS
    const metrics = new GatewayMetrics(undefined, { now: () => now })
    metrics.phaseEntered('auth')
    metrics.phaseEntered('auth')
    metrics.observedL1Lookup('miss')
    now += 3 * MINUTE_MS
    metrics.phaseEntered('auth')
    metrics.observedL1Lookup('hit')

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    for (const period of ['1h', '1d', '1w'] as const) {
      expect(snapshot.windows[period].auth).toEqual(count(3))
      expect(snapshot.windowsCache[period]?.l1?.misses).toBe(1)
      expect(snapshot.windowsCache[period]?.l1?.hits).toBe(1)
    }
  })

  it('leaves an unobserved window and an unobserved phase absent rather than zero', () => {
    const metrics = new GatewayMetrics()
    const empty = metrics.telemetrySnapshot(STARTED_AT)
    expect(empty.windows['1m']).toEqual({})
    expect(empty.windows['1m'].auth).toBeUndefined()
    expect(empty.windows['1d']).toEqual({})

    metrics.phaseEntered('auth')
    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.windows['1m']).toEqual({ auth: count(1) })
    expect(snapshot.windows['5m']).toEqual({ auth: count(1) })
    expect(snapshot.windows['1h']).toEqual({ auth: count(1) })
    // The current partial hour is open in minute buckets, so day/week see the
    // same observation as 1h — an empty window still adds no zero row.
    expect(snapshot.windows['1d']).toEqual({ auth: count(1) })
    expect(snapshot.windows['1w']).toEqual({ auth: count(1) })
  })

  it('folds aged minutes into hours and drains retiredHours() exactly once', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 2 })
    metrics.phaseEntered('auth') // minute 0
    now += 2 * MINUTE_MS // minute 2: minute 0 is past the two-minute retention
    metrics.phaseEntered('route') // triggers the fold

    const retired = metrics.retiredHours()
    expect(retired).toEqual([hourRow(0, { auth: count(1) })])
    expect(metrics.retiredHours()).toEqual([])
    expect(retired.map(row => row.hourStart)).toEqual([new Date(BASE).toISOString()])

    // 1d sees both the folded hour and the still-open minute; the 1m window
    // no longer sees the folded one.
    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.retention).toEqual({ minuteBuckets: 2, hourBuckets: 168 })
    expect(snapshot.windows['1d']).toEqual({ auth: count(1), route: count(1) })
    expect(snapshot.windows['1m']).toEqual({ route: count(1) })
  })

  it('combines in-memory hours with supplied hour rows for 1d/1w', () => {
    let now = BASE + 3 * HOUR_MS // hour 3
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 2 })
    metrics.setHourRows([
      hourRow(2, { route: count(7) }), // one hour ago: inside both day and week
      hourRow(-22, { auth: count(100) }), // 25 hours ago: week only
      hourRow(-197, { auth: count(1000) }), // 200 hours ago: neither
    ])
    metrics.phaseEntered('auth') // minute 180 of hour 3
    now += 2 * MINUTE_MS
    metrics.phaseEntered('auth') // folds minute 180 into the in-memory hour 3

    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    // 1d = last 24 hours (hours -20..3) plus the open minute: the 25-hour-old
    // row is out.
    expect(snapshot.windows['1d']).toEqual({ auth: count(2), route: count(7) })
    // 1w = last 168 hours (hours -164..3) plus that open minute: the
    // 200-hour-old row is not.
    expect(snapshot.windows['1w']).toEqual({ auth: count(102), route: count(7) })
    // 1h is trailing from now: its current partial hour comes from minutes and
    // the preceding hour from the persisted row. 5m stays minute-only.
    expect(snapshot.windows['1h']).toEqual({ auth: count(1), route: count(7) })
    expect(snapshot.windows['5m']).toEqual({ auth: count(1) })

    // The constructor option feeds the same seam as the setter.
    const fromOption = new GatewayMetrics(undefined, {
      now: () => now,
      hourRows: [hourRow(2, { auth: count(3) })],
    })
    expect(fromOption.telemetrySnapshot(STARTED_AT).windows['1d']).toEqual({ auth: count(3) })
  })

  it('restores the trailing hour from persisted rows after a restart', () => {
    // A fresh process has no minute buckets; the previous hour must still be
    // visible because 1h is trailing from now, not from process startup.
    const now = BASE + 3 * HOUR_MS + 30 * MINUTE_MS
    const metrics = new GatewayMetrics(undefined, {
      now: () => now,
      hourRows: [hourRow(2, { auth: count(9) }), hourRow(1, { route: count(4) })],
    })
    const snapshot = metrics.telemetrySnapshot(STARTED_AT)
    expect(snapshot.windows['1h']).toEqual({ auth: count(9) })
    expect(snapshot.windows['5m']).toEqual({})
  })

  it('buckets cache/compression KPIs by period and restores them after a restart', () => {
    const now = BASE + 2 * HOUR_MS + 10 * MINUTE_MS
    const before = new GatewayMetrics(undefined, { now: () => now })
    before.usage({
      tenant: 'acme', model: 'mock-chat',
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110, cacheReadTokens: 40 },
      compression: { applied: true, stage: 'extractive', tokensBefore: 1000, tokensAfter: 700 },
    })
    before.observedL1Lookup('hit')
    const live = before.telemetrySnapshot(STARTED_AT)
    expect(live.windowsCache!['1h']).toMatchObject({
      hits: 1, misses: 0, hitRatio: 1, l1: { hits: 1, misses: 0, hitRatio: 1 },
    })
    expect(live.windowsCompression!['1h']).toMatchObject({
      requests: 1, applied: 1, skipped: 0, degraded: 0,
      tokensBefore: 1000, tokensAfter: 700, savedRatio: 0.3,
    })

    const restored = new GatewayMetrics(undefined, { now: () => now, hourRows: [before.openHourRow()!] })
      .telemetrySnapshot(STARTED_AT)
    expect(restored.windowsCache!['1h']).toMatchObject({ hits: 1, l1: { hits: 1 } })
    expect(restored.windowsCompression!['1h']).toMatchObject({ requests: 1, applied: 1, savedRatio: 0.3 })
    expect(restored.windowsCache!['5m']).toMatchObject({ hits: null, misses: null })
  })

  it('keeps a mid-hour restart visible by shipping and restoring the open hour', () => {
    const now = BASE + 2 * HOUR_MS + 10 * MINUTE_MS
    const before = new GatewayMetrics(undefined, { now: () => now })
    before.phaseEntered('auth')
    const open = before.openHourRow()
    expect(open).toEqual(hourRow(2, { auth: count(1) }))

    const after = new GatewayMetrics(undefined, { now: () => now, hourRows: [open!] })
    expect(after.telemetrySnapshot(STARTED_AT).windows['1h']).toEqual({ auth: count(1) })
    expect(after.telemetrySnapshot(STARTED_AT).windows['5m']).toEqual({})
  })

  it('does not double-count an hour present in memory and in the restored rows', () => {
    let now = BASE + 2 * HOUR_MS
    const metrics = new GatewayMetrics(undefined, { now: () => now, minuteBuckets: 2 })
    metrics.phaseEntered('auth')
    now = BASE + 3 * HOUR_MS // folds hour 2 into the in-memory hour bucket
    metrics.setHourRows([hourRow(2, { auth: count(9) })])
    expect(metrics.telemetrySnapshot(STARTED_AT).windows['1h']).toEqual({ auth: count(1) })
  })
})

describe('the Overview trend series', () => {
  const MINUTE_MS = 60_000
  const HOUR_MS = 3_600_000
  const BASE = Math.floor(Date.parse('2026-11-18T00:00:00.000Z') / MINUTE_MS) * MINUTE_MS
  const count = (entered: number, refused = 0, faults = 0) => ({ entered, refused, faults })

  it('emits one admitted/refused point per minute for 1m, 5m and 1h', () => {
    let now = BASE
    const metrics = new GatewayMetrics(undefined, { now: () => now })
    metrics.phaseEntered('auth') // minute 0
    metrics.phaseRefused('budget', 'over')
    now = BASE + 2 * MINUTE_MS
    metrics.phaseEntered('auth') // minute 2 — three admissions
    metrics.phaseEntered('auth')
    metrics.phaseEntered('auth')
    now = BASE + 4 * MINUTE_MS
    metrics.phaseEntered('auth') // minute 4 — the open minute
    metrics.phaseEntered('auth')
    metrics.phaseRefused('authorize', 'denied')

    const trend = metrics.telemetrySnapshot(STARTED_AT).trend!
    expect(trend['1m']).toHaveLength(2)
    expect(trend['5m']).toHaveLength(5)
    expect(trend['1h']).toHaveLength(60)
    // One point per minute, in timestamp order; a quiet minute is an explicit
    // zero rather than a hole the sparkline would silently compress away.
    expect(trend['5m'].map(point => point.admitted)).toEqual([1, 0, 3, 0, 2])
    expect(trend['5m'].map(point => point.refused)).toEqual([1, 0, 0, 0, 1])
    expect(trend['5m'].at(-1)).toMatchObject({ admitted: 2, refused: 1 })
    const times = trend['5m'].map(point => point.at)
    expect([...times].sort()).toEqual(times)
  })

  it('emits 24 hourly points for 1d and 7 daily points for 1w', () => {
    const now = BASE + 10 * MINUTE_MS
    const hourRows = [{
      hourStart: new Date(BASE - HOUR_MS).toISOString(),
      phases: { auth: count(9), budget: count(0, 2) },
    }]
    const metrics = new GatewayMetrics(undefined, { now: () => now, hourRows })
    metrics.phaseEntered('auth') // the open hour

    const trend = metrics.telemetrySnapshot(STARTED_AT).trend!
    expect(trend['1d']).toHaveLength(24)
    expect(trend['1w']).toHaveLength(7)
    // The current hour carries this process's open minute.
    expect(trend['1d'].at(-1)).toMatchObject({ admitted: 1, refused: 0 })
    // A restored hour contributes to both the hourly and the daily point.
    expect(trend['1d'].at(-2)).toMatchObject({ admitted: 9, refused: 2 })
    // BASE is midnight, so the restored hour belongs to the previous day.
    expect(trend['1w'].at(-2)!.admitted).toBeGreaterThanOrEqual(9)
    expect(trend['1w'].at(-1)!.admitted).toBe(1)
  })

  it('counts admitted as auth entries only, not every phase that ran', () => {
    const metrics = new GatewayMetrics(undefined, { now: () => BASE })
    metrics.phaseEntered('auth')
    metrics.phaseEntered('request')
    metrics.phaseEntered('authorize')
    const point = metrics.telemetrySnapshot(STARTED_AT).trend!['1m'].at(-1)!
    expect(point.admitted).toBe(1)
  })
})
