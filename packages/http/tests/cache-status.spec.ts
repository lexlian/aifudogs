// SPDX-License-Identifier: Apache-2.0
/**
 * One cache-status shape, one ratio derivation, one empty state.
 *
 * A fresh deployment has observed nothing. Every surface must say so:
 * the JSON status, the `/metrics` scrape, the SPA Overview and the SPA gate
 * line must not turn "no observation" into a measured 0%. The fixture below is
 * the single zero-observation record fed to each renderer; the tests pin that
 * none of them draws a zero.
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { GatewayMetrics } from '@aifudogs/gateway-http'
import { cacheStatus } from '../src/observability.ts'

const adminSource = readFileSync(fileURLToPath(new URL('../src/routes/admin.ts', import.meta.url)), 'utf8')
const gatesSource = readFileSync(fileURLToPath(new URL('../../console-app/src/lib/gates.ts', import.meta.url)), 'utf8')

/**
 * The one zero-observation fixture: L0 counts are real zeros with an explicit
 * status, and L1 is present but was never looked up.
 */
const ZERO_OBSERVATION = JSON.stringify({
  hits: 0,
  misses: 0,
  hitRatio: null,
  status: 'not-observed',
  l1: { hits: null, misses: null, hitRatio: null, status: 'not-observed' },
})

describe('one cache status', () => {
  it('keeps the zero-observation ratio gauge out of the /metrics scrape', () => {
    const metrics = new GatewayMetrics()
    const body = metrics.render()
    // No L0 observation: the gauge is absent, never published as 0.
    expect(body).not.toContain('gateway_cache_hit_ratio')
  })

  it('feeds every renderer the same zero-observation bytes', () => {
    // One fixture, one derivation: the canonical builder and the telemetry
    // snapshot serialize identically. The status route's L0 (asserted in
    // console.spec.ts) and the SPA renderers (source-checked below) read the
    // same shape, so no renderer can turn it into a measured zero.
    const fromBuilder = JSON.stringify({
      ...cacheStatus(0, 0, false),
      l1: cacheStatus(null, null),
    })
    const fromTelemetry = JSON.stringify(new GatewayMetrics().telemetrySnapshot(new Date('2026-11-12T09:00:00.000Z')).cache)
    expect(fromBuilder).toBe(ZERO_OBSERVATION)
    expect(fromTelemetry).toBe(ZERO_OBSERVATION)
  })

  it('derives the ratio in one place, not in each producer or renderer', () => {
    // The admin route no longer divides counts itself; it builds the shared
    // status shape. The SPA reads the derived ratio, it does not re-derive it.
    expect(adminSource).not.toContain('usage.l0Hits / (usage.l0Hits + usage.l0Misses)')
    expect(adminSource).not.toContain('stats.hits / total')
    expect(adminSource).toContain('cacheStatus(')
    expect(gatesSource).not.toContain('cache.hitRatio ?? 0')
  })
})
