// SPDX-License-Identifier: Apache-2.0
/**
 * The shared durable projections, pinned byte-for-byte.
 *
 * One source fact goes into each projection; the serialized key set and values
 * are compared as canonical bytes, never with "looks the same". A field added,
 * dropped or renamed in a projection fails here before any durable consumer
 * can drift with it.
 */
import { describe, expect, it } from 'vitest'
import { billingPriceOf, cacheDecisionRecord, routeDecisionRecord } from '@aifudogs/gateway-plugin'
import type { BillingFact, CacheDecisionRecord } from '@aifudogs/gateway-plugin'

/** Canonical bytes: keys sorted, no whitespace — the same rule the chain uses. */
function bytes(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(bytes).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${bytes(record[key])}`).join(',')}}`
}

describe('the route decision projection', () => {
  const route = {
    model: 'upstream-7',
    provider: 'provider-7',
    reason: 'registry:fast-chat',
    upstream: 'https://provider-7.example/v1',
    region: 'eu-west',
    // Fields the ledger/audit/span do NOT project: they must not leak in.
    gatewayModel: 'fast-chat',
    targetId: 'provider-7:upstream-7',
  } as const

  it('projects exactly the six route keys, byte for byte', () => {
    const record = routeDecisionRecord({ route })
    expect(Object.keys(record).sort()).toEqual([
      'provider',
      'region',
      'routeReason',
      'servedModel',
      'upstream',
      'upstreamModel',
    ])
    expect(bytes(record)).toBe(bytes({
      servedModel: 'upstream-7',
      upstreamModel: 'upstream-7',
      routeReason: 'registry:fast-chat',
      provider: 'provider-7',
      upstream: 'https://provider-7.example/v1',
      region: 'eu-west',
    }))
  })

  it('derives servedModel and upstreamModel from the one route.model field', () => {
    const record = routeDecisionRecord({ route })
    expect(record.servedModel).toBe(route.model)
    expect(record.upstreamModel).toBe(route.model)
    expect(record.servedModel).toBe(record.upstreamModel)
  })

  it('emits no key at all when no route resolved', () => {
    expect(bytes(routeDecisionRecord({}))).toBe('{}')
    expect(bytes(routeDecisionRecord({ route: undefined }))).toBe('{}')
  })

  it('omits optional facts rather than writing explicit undefined', () => {
    const record = routeDecisionRecord({ route: { model: 'only-model' } })
    expect(bytes(record)).toBe(bytes({ servedModel: 'only-model', upstreamModel: 'only-model' }))
  })
})

describe('the cache decision projection', () => {
  const cases: readonly {
    readonly name: string
    readonly facts: Parameters<typeof cacheDecisionRecord>[0]
    readonly expected: CacheDecisionRecord
  }[] = [
    {
      name: 'an L1 hit',
      facts: { mode: 'hit', servedL1: true },
      expected: { hit: true, usageHit: 'gateway', layer: 'L1' },
    },
    {
      name: 'an L0 provider read',
      facts: { mode: 'miss', providerCacheRead: true },
      expected: { hit: false, usageHit: 'provider', layer: 'L0' },
    },
    {
      name: 'a plain miss',
      facts: { mode: 'miss' },
      expected: { hit: false, usageHit: 'none', layer: 'none' },
    },
    {
      name: 'a bypass',
      facts: { mode: 'bypass' },
      expected: { hit: false, usageHit: 'none', layer: 'none' },
    },
    {
      name: 'no L1 decision at all',
      facts: {},
      expected: { hit: false, usageHit: 'none', layer: 'none' },
    },
    {
      name: 'a single-flight replay (narrow audit bool, served L1)',
      facts: { mode: 'miss', servedL1: true },
      expected: { hit: false, usageHit: 'gateway', layer: 'L1' },
    },
    {
      name: 'a bypass with a provider read',
      facts: { mode: 'bypass', providerCacheRead: true },
      expected: { hit: false, usageHit: 'provider', layer: 'L0' },
    },
  ]

  for (const testCase of cases) {
    it(`${testCase.name} yields exactly the three named views`, () => {
      const record = cacheDecisionRecord(testCase.facts)
      expect(Object.keys(record).sort()).toEqual(['hit', 'layer', 'usageHit'])
      expect(bytes(record)).toBe(bytes(testCase.expected))
    })
  }
})

describe('the shared billing projection', () => {
  it('projects every priced field byte for byte', () => {
    const fact: BillingFact = {
      costMicros: 2_500_000,
      listMicros: 3_000_000,
      effectiveMicros: 2_600_000,
      rateCardVersion: 'card-7',
      skuId: 'provider:model:text',
      currency: 'USD',
      priceSource: 'catalog',
      tierFromInputTokens: 8_192,
      cacheSavingsMicros: 500_000,
    }
    const price = billingPriceOf(fact)
    expect(bytes(price)).toBe(bytes({
      skuId: 'provider:model:text',
      rateCardVersion: 'card-7',
      costMicros: 2_500_000,
      contractCostMicros: 2_500_000,
      currency: 'USD',
      listCostMicros: 3_000_000,
      effectiveCostMicros: 2_600_000,
      priceSource: 'catalog',
      tierFromInputTokens: 8_192,
      cacheSavingsMicros: 500_000,
    }))
  })

  it('carries the reason and no amount for an unpriced fact', () => {
    const fact: BillingFact = {
      skuId: 'provider:model:text',
      currency: 'USD',
      unpricedReason: 'no rate card prices the served model',
    }
    expect(bytes(billingPriceOf(fact))).toBe(bytes({
      skuId: 'provider:model:text',
      unpricedReason: 'no rate card prices the served model',
    }))
  })

  it('is empty when nothing priced the request', () => {
    expect(bytes(billingPriceOf(undefined))).toBe('{}')
  })
})
