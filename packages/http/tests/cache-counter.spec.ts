// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GatewayMetrics } from '@aifudogs/gateway-http'

/** an L1 gateway hit must not be emitted as an L0-family cache miss. */
const STARTED_AT = new Date('2026-01-01T00:00:00.000Z')
const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }

describe('L1 cache counter ownership', () => {
  it('does not emit an L1 gateway hit as an L1 hit/miss/ratio series', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 't',
      model: 'm',
      cacheLayer: 'L1',
      usage: EMPTY_USAGE,
      costMicros: 0,
    })
    metrics.observedL1Lookup('hit')

    const text = metrics.render()
    // observedL1Lookup() is the only producer of L1 observations: the L0-family
    // hit/miss/ratio counters must carry no layer="L1" series at all.
    expect(text).not.toContain('gateway_cache_hits_total{layer="L1"}')
    expect(text).not.toContain('gateway_cache_misses_total{layer="L1"}')
    expect(text).not.toContain('gateway_cache_hit_ratio{layer="L1"}')
    // The lookup is still counted, on its own series.
    expect(text).toContain('gateway_cache_l1_lookup_total{result="hit"} 1')
  })

  it('folds an L1 gateway hit into telemetry.cache.l1, not the top-level L0 miss count', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 't',
      model: 'm',
      cacheLayer: 'L1',
      usage: EMPTY_USAGE,
      costMicros: 0,
    })
    metrics.observedL1Lookup('hit')

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.cache.misses).toBe(0)
    expect(telemetry.cache.l1).toEqual({ hits: 1, misses: 0, hitRatio: 1, status: 'observed' })
  })

  it('counts an L1 gateway miss only on the L1 lookup series', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({
      tenant: 't',
      model: 'm',
      cacheLayer: 'L1',
      usage: EMPTY_USAGE,
      costMicros: 0,
    })
    metrics.observedL1Lookup('miss')

    const text = metrics.render()
    expect(text).toContain('gateway_cache_l1_lookup_total{result="miss"} 1')
    expect(text).not.toContain('gateway_cache_misses_total{layer="L1"}')
    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.cache.l1).toEqual({ hits: 0, misses: 1, hitRatio: 0, status: 'observed' })
    expect(telemetry.cache.misses).toBe(0)
  })

  it('does not fold L1 misses written to the registry into the top-level cache.misses', () => {
    const metrics = new GatewayMetrics()
    // Model any producer that writes an L1 miss series directly: the top-level
    // telemetry cache is the L0 family and must ignore it.
    metrics.registry
      .counter('gateway_cache_misses_total', 'Requests with no provider prompt-cache read, by layer.')
      .inc({ layer: 'L1' }, 3)

    const telemetry = metrics.telemetrySnapshot(STARTED_AT)
    expect(telemetry.cache.misses).toBe(0)
    expect(telemetry.cache.hitRatio).toBeNull()
  })

  it('still derives the L0 ratio from provider cache reads', () => {
    const metrics = new GatewayMetrics()
    metrics.usage({ tenant: 't', model: 'm', usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 90 } })
    metrics.usage({ tenant: 't', model: 'm', usage: { inputTokens: 100, outputTokens: 1 } })

    expect(metrics.render()).toContain('gateway_cache_hit_ratio{layer="L0"} 0.5')
    expect(metrics.telemetrySnapshot(STARTED_AT).cache).toMatchObject({ hits: 1, misses: 1, hitRatio: 0.5 })
  })

  it('keeps no observation a null ratio in both transports', () => {
    const metrics = new GatewayMetrics()
    expect(metrics.telemetrySnapshot(STARTED_AT).cache.hitRatio).toBeNull()
    expect(metrics.render()).not.toContain('gateway_cache_hit_ratio')
  })
})
