// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  bandOf,
  cacheRequestCount,
  formatRate,
  formatTally,
  gateAria,
  gateConfigOf,
  gateView,
  isUnwired,
} from '../src/lib/gates.ts'
import type { DataPlaneTelemetry, GateLineConfig } from '../src/lib/api.ts'
import type { Phase } from '../src/lib/manifest.ts'

/**
 * Verdict fixtures only: the SPA no longer ships defaults, so the tests
 * supply the numbers the control plane would have forwarded.
 */
const TEST_CONFIG: GateLineConfig = {
  windowSeconds: 300,
  basis: 'fault',
  thresholds: { healthyMax: 0.1, watchMax: 1 },
  minSamples: 2,
}

/**
 * The gate line's verdict (D-C10-8): the pass rate is the number, the fault
 * rate is the colour, and a window too small to mean anything is named rather
 * than coloured.
 */

function telemetry(phases: DataPlaneTelemetry['phases'], cache?: DataPlaneTelemetry['cache']): DataPlaneTelemetry {
  return {
    reportedAt: '2026-11-15T09:00:00.000Z',
    startedAt: '2026-11-15T08:00:00.000Z',
    windowSeconds: 300,
    windows: { '1m': {}, '5m': {}, '1h': {}, '1d': {}, '1w': {} },
    retention: { minuteBuckets: 60, hourBuckets: 168 },
    phases,
    providers: {},
    latency: { p50Ms: null, samples: 0 },
    plugins: { failures: 0 },
    fleet: { instances: 1, inFlight: 0 },
    cache: cache ?? { hits: 0, misses: 0, hitRatio: null },
    compression: {
      requests: 0,
      applied: 0,
      skipped: 0,
      degraded: 0,
      tokensBefore: 0,
      tokensAfter: 0,
      savedRatio: null,
    },
  }
}

function phase(entered: number, refused: number, faults: number) {
  return { entered, refused, faults, window: { entered, refused, faults } }
}

describe('the gate verdict', () => {
  it('bands on the configured inclusive upper bounds', () => {
    expect(bandOf(0, TEST_CONFIG)).toBe('healthy')
    expect(bandOf(0.1, TEST_CONFIG)).toBe('healthy')
    expect(bandOf(0.11, TEST_CONFIG)).toBe('watch')
    expect(bandOf(1, TEST_CONFIG)).toBe('watch')
    expect(bandOf(1.01, TEST_CONFIG)).toBe('critical')
  })

  it('formats a rate without trailing zeros or a fake precision', () => {
    expect(formatRate(100)).toBe('100%')
    expect(formatRate(99.92)).toBe('99.92%')
    expect(formatRate(99.9)).toBe('99.9%')
    expect(formatRate(0)).toBe('0%')
  })

  it('shows the pass rate but colours by the fault rate by default', () => {
    const view = gateView({
      phase: 'authorize',
      producer: 'present',
      telemetry: telemetry({ authorize: phase(1000, 100, 0) }),
      config: TEST_CONFIG,
    })
    // 10 % denied is the policy working, not an outage.
    expect(view.rate).toBeCloseTo(90)
    expect(view.health).toBe('healthy')
    expect(view.status).toBe('fault rate in band')
  })

  it('colours by the refusal rate when the deployment asks for it', () => {
    const view = gateView({
      phase: 'authorize',
      producer: 'present',
      telemetry: telemetry({ authorize: phase(1000, 100, 0) }),
      config: { ...TEST_CONFIG, basis: 'refusal' },
    })
    expect(view.rate).toBeCloseTo(90)
    expect(view.health).toBe('critical')
    expect(view.status).toBe('refusal rate in band')
  })

  it('refuses a verdict below the sample guard but still shows the rate', () => {
    const view = gateView({
      phase: 'budget',
      producer: 'present',
      telemetry: telemetry({ budget: phase(1, 0, 0) }),
      config: TEST_CONFIG,
    })
    expect(view.rate).toBe(100)
    expect(view.health).toBe('insufficient')
    expect(view.status).toContain('n=1')
  })

  it('names a gate that has no producer, no series, or only legacy refusals', () => {
    expect(gateView({
      phase: 'compress',
      producer: 'absent',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    }).health).toBe('absent')

    expect(gateView({
      phase: 'auth',
      producer: 'present',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    }).status).toBe('not reported')

    const legacy = gateView({
      phase: 'route',
      producer: 'present',
      telemetry: telemetry({ route: 2 }),
      config: TEST_CONFIG,
    })
    expect(legacy.rate).toBeNull()
    expect(legacy.refused).toBe(2)
    expect(legacy.status).toBe('refusals only')
    expect(gateAria(legacy)).toContain('2 refused, no rate')
  })

  it('separates unwired provision from present or disabled provision', () => {
    expect(isUnwired('absent')).toBe(true)
    expect(isUnwired('present')).toBe(false)
    expect(isUnwired('disabled')).toBe(false)

    // Counters without a scoped handler still prove the phase runs; in that
    // case the caller passes 'present' rather than 'absent'.
    const counted = gateView({
      phase: 'streamChunk',
      producer: 'present',
      telemetry: telemetry({ streamChunk: { entered: 4, refused: 0, faults: 0, window: { entered: 4, refused: 0, faults: 0 } } }),
      config: TEST_CONFIG,
    })
    expect(counted.health).not.toBe('absent')
  })

  /** A compression result above the sample guard, with 30 % saved. */
  function savingsCompression(overrides: Partial<DataPlaneTelemetry['compression']> = {}): DataPlaneTelemetry['compression'] {
    return {
      requests: 100,
      applied: 90,
      skipped: 8,
      degraded: 2,
      tokensBefore: 10_000,
      tokensAfter: 7_000,
      savedRatio: 0.3,
      ...overrides,
    }
  }

  it('names the compress gate from its catalog producer, not a refusal decision', () => {
    const absent = gateView({
      phase: 'compress',
      producer: 'absent',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    })
    expect(absent).toMatchObject({ health: 'absent', status: 'not configured', kind: 'saved', rate: null, entered: null })

    const disabled = gateView({
      phase: 'compress',
      producer: 'disabled',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    })
    expect(disabled).toMatchObject({ health: 'disabled', status: 'disabled by config', kind: 'saved', rate: null, entered: null })
    expect(gateAria(absent)).toContain('not configured')
    expect(gateAria(disabled)).toContain('disabled by config')
  })

  it('names an active compressor with no observations instead of drawing zero', () => {
    const missing = gateView({
      phase: 'compress',
      producer: 'present',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    })
    expect(missing).toMatchObject({ health: 'unreported', status: 'not reported', kind: 'saved', rate: null })

    const empty = gateView({
      phase: 'compress',
      producer: 'present',
      telemetry: { ...telemetry({}), compression: savingsCompression({ requests: 0, savedRatio: null }) },
      config: TEST_CONFIG,
    })
    expect(empty.health).toBe('unreported')
    expect(empty.entered).toBeNull()
  })

  it('draws the token-saving ratio as a value KPI, withheld below the sample guard', () => {
    const view = gateView({
      phase: 'compress',
      producer: 'present',
      telemetry: { ...telemetry({}), compression: savingsCompression() },
      config: TEST_CONFIG,
    })
    expect(view.rate).toBeCloseTo(30)
    expect(view.health).toBe('value')
    expect(view.entered).toBe(100)
    expect(view.refused).toBeNull()
    expect(view.status).toBe('tokens saved')
    expect(view.kind).toBe('saved')
    expect(gateAria(view)).toContain('30% tokens saved, 100 requests')

    const few = gateView({
      phase: 'compress',
      producer: 'present',
      telemetry: { ...telemetry({}), compression: savingsCompression({ requests: 1 }) },
      config: TEST_CONFIG,
    })
    expect(few.rate).toBeCloseTo(30)
    expect(few.entered).toBe(1)
    expect(few.health).toBe('insufficient')
  })

  it('prefers the selected period\'s cache and compression counters', () => {
    const cache = gateView({
      phase: 'cacheLookup', producer: 'present',
      telemetry: telemetry({}, { hits: 0, misses: 0, hitRatio: null }),
      config: TEST_CONFIG,
      windowCache: { hits: 5, misses: 5, hitRatio: 0.5, l1: { hits: 1, misses: 1, hitRatio: 0.5 } },
    })
    // The ✓ bubble counts requests (the L0 denominator), not L0 + L1: those
    // are two layers of the same 10 calls, not 12 separate requests.
    expect(cache.tallies.flat().map(item => item.value)).toEqual([10, 5, 1])
    expect(cache.entered).toBe(10)
    expect(cache.rate).toBeCloseTo(50)

    const compress = gateView({
      phase: 'compress', producer: 'present',
      telemetry: { ...telemetry({}), compression: { requests: 0, applied: 0, skipped: 0, degraded: 0, tokensBefore: 0, tokensAfter: 0, savedRatio: null } },
      config: TEST_CONFIG,
      windowCompression: {
        requests: 4, applied: 3, skipped: 1, degraded: 0,
        tokensBefore: 1_000, tokensAfter: 700, savedRatio: 0.3,
      },
    })
    expect(compress.tallies.flat().map(item => item.value)).toEqual([3, 1])
    expect(compress.rate).toBeCloseTo(30)
  })

  it('counts one cache lookup per request when both layers report', () => {
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
      windowCache: {
        hits: 8, misses: 42, hitRatio: 0.16,
        l1: { hits: 0, misses: 50, hitRatio: 0 },
      },
    })
    expect(view.entered).toBe(50)
    expect(view.tallies.flat().map(item => item.value)).toEqual([50, 8, 0])
    expect(view.rate).toBeCloseTo(16)
    // The Cache card reads the same helper, so the two surfaces cannot drift.
    expect(cacheRequestCount({
      hits: 8, misses: 42, hitRatio: 0.16,
      l1: { hits: 0, misses: 50, hitRatio: 0 },
    })).toBe(50)
  })

  it('shows no zero bubbles for a generic phase that was never observed', () => {
    const view = gateView({
      phase: 'authorize',
      producer: 'present',
      telemetry: telemetry({ authorize: phase(0, 0, 0) }),
      config: TEST_CONFIG,
    })
    expect(view.status).toBe('not reported')
    expect(view.entered).toBeNull()
    expect(view.refused).toBeNull()
    expect(view.tallies).toEqual([])
  })

  it('does not borrow lifetime tallies when no period window was selected', () => {
    const view = gateView({
      phase: 'auth',
      producer: 'present',
      telemetry: telemetry({ auth: phase(50, 1, 0) }),
      config: TEST_CONFIG,
      allowDefaultWindow: false,
    })
    expect(view.health).toBe('unreported')
    expect(view.entered).toBeNull()
    expect(view.tallies).toEqual([])
  })

  it('judges a node from its period window without a lifetime phase', () => {
    const view = gateView({
      phase: 'authorize',
      producer: 'present',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
      window: { entered: 50, refused: 1, faults: 0 },
    })
    expect(view.health).toBe('healthy')
    expect(view.rate).toBeCloseTo(98)
    expect(view.status).toBe('fault rate in band')
    expect(view.tallies.flat().map(item => item.value)).toEqual([49, 1])
  })

  it('reads the node numbers from the selected window, not lifetime counters', () => {
    // After a restart the lifetime counters start at zero while the restored
    // window still carries the requests. The bubbles must follow the window.
    const view = gateView({
      phase: 'auth',
      producer: 'present',
      telemetry: telemetry({ auth: phase(0, 0, 0) }),
      config: TEST_CONFIG,
      window: { entered: 50, refused: 1, faults: 0 },
    })
    expect(view.entered).toBe(50)
    expect(view.refused).toBe(1)
    expect(view.tallies.flat().map(item => item.value)).toEqual([50, 49, 1])
  })

  it('withholds both value-KPI colours when the selected window has no judged phase', () => {
    for (const phase of ['compress', 'cacheLookup'] as const) {
      const view = gateView({
        phase,
        producer: 'present',
        telemetry: { ...telemetry({}), compression: savingsCompression() },
        config: TEST_CONFIG,
        windowSampled: false,
      })
      expect(view.health).toBe('unreported')
      expect(view.rate).toBeNull()
      expect(view.status).toBe('not reported')
      expect(view.tallies).toEqual([])
      expect(gateAria(view)).toContain('not reported')
    }
  })

  it('draws no green zero bubble for a value KPI with no observations', () => {
    // Zero lookups is "not reported", not a measured 0 % hit rate. Both nodes
    // must fall back to the muted `—` meta line instead of a green tally.
    for (const phase of ['compress', 'cacheLookup'] as const) {
      const view = gateView({
        phase,
        producer: 'present',
        telemetry: telemetry({}),
        config: TEST_CONFIG,
      })
      expect(view.health).toBe('unreported')
      expect(view.tallies).toEqual([])
    }
  })

  it('keeps the request classification step green, even with a fault or one sample', () => {
    // `request` writes the data class for `authorize`; it never refuses a
    // caller, so a fault there is a broken detector, not a gate verdict.
    const faulty = gateView({
      phase: 'request',
      producer: 'present',
      telemetry: telemetry({ request: phase(1, 1, 1) }),
      config: TEST_CONFIG,
    })
    expect(faulty.health).toBe('healthy')
    expect(faulty.status).toBe('classification step')
    expect(faulty.rate).toBe(0)
    expect(gateAria(faulty)).toContain('classification step')

    // The sample guard is for verdicts; this step has none to withhold.
    const quiet = gateView({
      phase: 'request',
      producer: 'present',
      telemetry: telemetry({ request: phase(1, 0, 0) }),
      config: TEST_CONFIG,
    })
    expect(quiet.health).toBe('healthy')

    // No producer is still an honest absence, never a green step.
    expect(gateView({
      phase: 'request',
      producer: 'absent',
      telemetry: telemetry({}),
      config: TEST_CONFIG,
    }).health).toBe('absent')
  })

  it('shows the cache hit rate as a value, never as a failure', () => {
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}, { hits: 40, misses: 60, hitRatio: 0.4 }),
      config: TEST_CONFIG,
    })
    expect(view.rate).toBeCloseTo(40)
    expect(view.health).toBe('value')
    expect(view.kind).toBe('hit')
    expect(gateAria(view)).toContain('40% cache hit')
  })

  it('draws the L1 hit rate when only L1 reported lookups', () => {
    // The provider cache was idle (L0 ratio null) but the gateway cache ran:
    // the value KPI must use L1's own ratio, not fall back to "not reported".
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}, { hits: 0, misses: 0, hitRatio: null, l1: { hits: 3, misses: 1, hitRatio: 0.75 } }),
      config: TEST_CONFIG,
    })
    expect(view.health).toBe('value')
    expect(view.rate).toBeCloseTo(75)
    expect(view.entered).toBe(4)
    expect(gateAria(view)).toContain('75% cache hit')
  })

  it('keeps the sample guard on an L1-only KPI, printing the rate but withholding a verdict', () => {
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}, { hits: 0, misses: 0, hitRatio: null, l1: { hits: 1, misses: 0, hitRatio: 1 } }),
      config: TEST_CONFIG,
    })
    expect(view.health).toBe('insufficient')
    expect(view.rate).toBeCloseTo(100)
  })

  it('stays unreported when no layer observed a lookup', () => {
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}, { hits: 0, misses: 0, hitRatio: null }),
      config: TEST_CONFIG,
    })
    expect(view.health).toBe('unreported')
    expect(view.rate).toBeNull()
  })

  it('keeps the L0 ratio when both layers reported', () => {
    const view = gateView({
      phase: 'cacheLookup',
      producer: 'present',
      telemetry: telemetry({}, { hits: 40, misses: 60, hitRatio: 0.4, l1: { hits: 9, misses: 1, hitRatio: 0.9 } }),
      config: TEST_CONFIG,
    })
    expect(view.rate).toBeCloseTo(40)
  })

  it('takes the four numbers only from settings, and names their absence', () => {
    expect(gateConfigOf(undefined)).toBeNull()
    expect(gateConfigOf({})).toBeNull()
    expect(gateConfigOf({ console: {} })).toBeNull()
    // An older control plane that sends part of the block is not a source of
    // guessed thresholds: it degrades to the named not_configured state.
    expect(gateConfigOf({ console: { gates: { minSamples: 50 } } })).toBeNull()
    expect(gateConfigOf({ console: { gates: TEST_CONFIG } })).toEqual(TEST_CONFIG)
    const forwarded: GateLineConfig = { ...TEST_CONFIG, basis: 'refusal', minSamples: 50 }
    expect(gateConfigOf({ console: { gates: forwarded } })).toEqual(forwarded)
  })
})

describe('the gate node tallies', () => {
  const view = (phase: Phase, data: DataPlaneTelemetry) => gateView({
    phase, producer: 'present', telemetry: data, config: TEST_CONFIG,
  })

  it('puts a total only at the two ends of the request', () => {
    const data = telemetry({
      auth: phase(200, 4, 0),
      budget: phase(100, 2, 1),
      complete: phase(96, 0, 0),
      audit: phase(96, 0, 0),
    })
    expect(view('auth', data).tallies[0]?.[0]?.kind).toBe('total')
    expect(view('complete', data).tallies[0]?.[0]?.kind).toBe('total')
    expect(view('audit', data).tallies[0]?.[0]?.kind).toBe('total')
    expect(view('budget', data).tallies.flat().some(t => t.kind === 'total')).toBe(false)
  })

  it('merges refusals and faults into one red tally with a split accessible name', () => {
    const rows = view('route', telemetry({ route: phase(100, 3, 2) })).tallies
    expect(rows).toHaveLength(1)
    expect(rows[0]?.map(t => [t.kind, t.value, t.label])).toEqual([
      ['done', 95, '95 processed'],
      ['block', 5, '3 blocked and 2 errors'],
    ])
  })

  it('puts compress applied, skipped and degraded on one line', () => {
    const data = {
      ...telemetry({}),
      compression: {
        requests: 100, applied: 90, skipped: 8, degraded: 2,
        tokensBefore: 1_000, tokensAfter: 700, savedRatio: 0.3,
      },
    }
    const rows = view('compress', data).tallies
    expect(rows).toHaveLength(1)
    expect(rows[0]?.map(t => t.kind)).toEqual(['done', 'warn', 'error'])
  })

  it('shows an L1 cache row only when the snapshot reports one', () => {
    const l0only = telemetry({}, { hits: 40, misses: 60, hitRatio: 0.4 })
    const both = telemetry({}, { hits: 40, misses: 60, hitRatio: 0.4, l1: { hits: 25, misses: 75, hitRatio: 25 / 100 } })
    expect(view('cacheLookup', l0only).tallies.flat().map(t => t.glyph)).toEqual(['✓', 'L0:'])
    expect(view('cacheLookup', both).tallies.flat().map(t => t.glyph)).toEqual(['✓', 'L0:', 'L1:'])
  })

  it('compacts large counts without inventing precision', () => {
    expect(formatTally(999)).toBe('999')
    expect(formatTally(1_000)).toBe('1k')
    expect(formatTally(3_249)).toBe('3.2k')
  })
})
