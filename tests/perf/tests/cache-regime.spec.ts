// SPDX-License-Identifier: Apache-2.0
/**
 * Tests for the cache-regime gate (D-PERF-3).
 *
 * The gate is the property the runbook demands of the whole harness — "prove
 * the harness can fail" — applied to the cache dimension. A run that declares
 * `cold` and observes L1 hits must fail, and a run that observes nothing must
 * not be mistaken for a run that observed misses.
 */

import { describe, expect, it } from 'vitest'

import {
  cacheStateField,
  parseCachePrefix,
  verifyCacheRegime,
  type RegimeObservation,
} from '../lib/cache-regime.ts'
import { buildPlan, expectedCacheHits } from '../lib/scenarios.ts'
import type { PlannedCall } from '../lib/scenarios.ts'

function observation(overrides: Partial<RegimeObservation> = {}): RegimeObservation {
  return {
    hits: 0,
    misses: 50,
    bypasses: 0,
    off: 0,
    distinctPrefixes: 50,
    calls: 50,
    ...overrides,
  }
}

/** A plan of N distinct requests. */
function planOf(n: number, overrides: Record<string, unknown> = {}) {
  const plan = buildPlan('chat', { seed: 1, count: n, ...overrides })
  return plan
}

describe('cacheStateField', () => {
  it('classifies the four header values', () => {
    expect(cacheStateField('hit')).toBe('hits')
    expect(cacheStateField('miss')).toBe('misses')
    expect(cacheStateField('bypass')).toBe('bypasses')
    expect(cacheStateField('off')).toBe('off')
  })

  it('ignores an absent or unknown value', () => {
    expect(cacheStateField('')).toBeUndefined()
    expect(cacheStateField('something-else')).toBeUndefined()
  })
})

describe('parseCachePrefix', () => {
  it('reads the prefix from the plan header', () => {
    expect(parseCachePrefix('prefix=abc123def456;stable=1024;bp=1;eligible=true')).toBe('abc123def456')
  })

  it('returns undefined for an absent, `none` or short header', () => {
    expect(parseCachePrefix(null)).toBeUndefined()
    expect(parseCachePrefix('none')).toBeUndefined()
    expect(parseCachePrefix('prefix=abc')).toBeUndefined()
  })
})

describe('verifyCacheRegime', () => {
  it('passes a cold run whose requests were all misses', () => {
    const plan = planOf(50)
    expect(plan.expectedCacheHits).toBe(0)
    expect(verifyCacheRegime(plan, observation())).toBeUndefined()
  })

  it('fails a cold run whose requests were served from the cache', () => {
    const plan = planOf(50)
    const violation = verifyCacheRegime(plan, observation({ hits: 40, misses: 10 }))
    expect(violation?.code).toBe('cache_regime_violated')
    expect(violation?.message).toContain('expected about 0 L1 hits')
  })

  it('passes a mixed run whose hits match the declared repeat rate', () => {
    const plan = buildPlan('chat', { seed: 1, count: 50, cacheRegime: 'mixed', cacheRepeatRate: 0.2 })
    expect(plan.expectedCacheHits).toBe(10)
    expect(verifyCacheRegime(plan, observation({ hits: 10, misses: 40 }))).toBeUndefined()
  })

  it('fails a mixed run with far fewer hits than declared', () => {
    const plan = buildPlan('chat', { seed: 1, count: 50, cacheRegime: 'mixed', cacheRepeatRate: 0.2 })
    const violation = verifyCacheRegime(plan, observation({ hits: 1, misses: 49 }))
    expect(violation?.code).toBe('cache_regime_violated')
  })

  it('passes a duplicate plan whose repeats hit', () => {
    const plan = buildPlan('duplicate', { seed: 7, count: 20, duplicates: 10 })
    const hits = plan.expectedCacheHits
    expect(hits).toBeGreaterThan(0)
    expect(verifyCacheRegime(plan, observation({ calls: 20, hits, misses: 20 - hits, distinctPrefixes: 0 })))
      .toBeUndefined()
  })

  it('does not fail when no cache verdict was observed at all', () => {
    // An older gateway, or a route without the header, cannot verify anything.
    // That is absence of evidence, not a violation.
    const plan = planOf(50)
    expect(verifyCacheRegime(plan, observation({ hits: 0, misses: 0, bypasses: 0, off: 0 })))
      .toBeUndefined()
  })

  it('counts bypasses and off apart from misses', () => {
    const plan = planOf(50)
    // A bypass-heavy run still has zero hits, so the L1 claim holds.
    expect(verifyCacheRegime(plan, observation({ misses: 0, bypasses: 50, off: 0 })))
      .toBeUndefined()
  })

  it('asserts the L0 prefix count only when the plan claims one', () => {
    const shared = buildPlan('chat', { seed: 1, count: 20, prefixShape: 'shared' })
    expect(shared.expectedDistinctPrefixes).toBe(20)
    const violation = verifyCacheRegime(shared, observation({
      calls: 20, misses: 20, distinctPrefixes: 1,
    }))
    expect(violation?.code).toBe('cache_regime_violated')
    expect(violation?.message).toContain('prefix')

    // With no stable-prefix region the L0 layer is inert: nothing to assert.
    const none = buildPlan('chat', { seed: 1, count: 20, prefixShape: 'none' })
    expect(none.expectedDistinctPrefixes).toBeUndefined()
    expect(verifyCacheRegime(none, observation({ calls: 20, distinctPrefixes: 1 })))
      .toBeUndefined()
  })

  it('scales the expectation to the number of calls actually executed', () => {
    const plan = buildPlan('chat', { seed: 1, count: 100, cacheRegime: 'mixed', cacheRepeatRate: 0.2 })
    expect(plan.expectedCacheHits).toBe(20)
    // A deadline stopped the run after ten calls: the expectation is 2 hits.
    expect(verifyCacheRegime(plan, observation({ calls: 10, hits: 2, misses: 8 })))
      .toBeUndefined()
  })

  it('reports no violation on an empty run', () => {
    const plan = planOf(10)
    expect(verifyCacheRegime(plan, observation({ calls: 0, misses: 0 }))).toBeUndefined()
  })
})

describe('the expected hit count is derived from the plan, not guessed', () => {
  it('matches the distinct L1 keys of a generated plan', () => {
    const calls: PlannedCall[] = [
      { id: '0', method: 'POST', path: '/v1/chat/completions', headers: {}, stream: false, tags: { scenario: 'chat', session: '0' },
        body: { model: 'm', messages: [{ role: 'user', content: 'a' }], max_tokens: 10 } },
      { id: '1', method: 'POST', path: '/v1/chat/completions', headers: {}, stream: true, tags: { scenario: 'chat', session: '1' },
        body: { model: 'm', messages: [{ role: 'user', content: 'a' }], max_tokens: 10 } },
      { id: '2', method: 'POST', path: '/v1/chat/completions', headers: {}, stream: false, tags: { scenario: 'chat', session: '2' },
        body: { model: 'm', messages: [{ role: 'user', content: 'b' }], max_tokens: 10 } },
      { id: '3', method: 'GET', path: '/v1/models', headers: {}, stream: false, body: null,
        tags: { scenario: 'admin', session: '3' } },
    ]
    // calls 0 and 1 are identical except for `stream`, which is excluded
    // from the L1 key — so exactly one hit. The admin GET is not a data-plane
    // request and cannot hit the response cache.
    expect(expectedCacheHits(calls)).toBe(1)
  })
})
