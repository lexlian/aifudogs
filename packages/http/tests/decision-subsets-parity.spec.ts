// SPDX-License-Identifier: Apache-2.0
/**
 * The ledger row and the GenAI span consume declared subsets.
 *
 * Each fixture drives one source fact through the shared projection and then
 * through the real consumer (the usage builder or the span builder). The
 * serialized subset is compared as canonical bytes; a field added to the full
 * projection that a consumer must not yet carry fails here.
 */
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { UsageAccumulator } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import {
  billingPriceOf,
  cacheDecisionRecord,
  createRequestScope,
  routeDecisionRecord,
} from '@aifudogs/gateway-plugin'
import type { BillingFact } from '@aifudogs/gateway-plugin'
import { billingOf, buildUsageRecord, cacheFactsOf } from '../src/usage-record.ts'
import { buildGenAiSpan, spanOfRequest } from '../src/spans.ts'

/** Canonical bytes: keys sorted, no whitespace. */
function bytes(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(bytes).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${bytes(record[key])}`).join(',')}}`
}

const principal: Principal = { tenant: 'acme', principalId: 'u-1', keyId: 'k-1', roles: [] }

const route = {
  model: 'upstream-7',
  provider: 'provider-7',
  reason: 'registry:fast-chat',
  region: 'eu-west',
  upstream: 'https://provider-7.example/v1',
}

const priced: BillingFact = {
  costMicros: 2_500_000,
  rateCardVersion: 'card-7',
  skuId: 'provider-7:upstream-7:text',
  currency: 'USD',
  cacheSavingsMicros: 500_000,
}

function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-subset',
    model: 'fast-chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route,
    ...overrides,
  }
}

async function emptyScope() {
  const ctx = new Context()
  return (await createRequestScope(ctx, { requestId: 'req-subset', tenant: 'acme', principal })).scope
}

async function usageRow(cacheHit?: { usage: { inputTokens: number; outputTokens: number } }) {
  const scope = await emptyScope()
  const accumulator = new UsageAccumulator()
  accumulator.recordRoute('fast-chat', route)
  return buildUsageRecord({
    scope,
    request: request(),
    usage: accumulator,
    ...(cacheHit === undefined ? {} : { cacheHit }),
  })
}

describe('the declared route subsets', () => {
  it('the ledger row carries only provider and region from the projection', async () => {
    const row = await usageRow()
    const projected = routeDecisionRecord({ route }) as Record<string, unknown>
    expect(bytes({ provider: row.provider, region: row.region })).toBe(bytes({
      provider: projected.provider,
      region: projected.region,
    }))
    expect(bytes({ provider: row.provider, region: row.region })).toBe(bytes({
      provider: 'provider-7',
      region: 'eu-west',
    }))
  })

  it('the span carries served model, provider and reason — not region or upstream', () => {
    const span = spanOfRequest(request(), {
      requestId: 'req-subset',
      startedAt: '2026-11-19T00:00:00.000Z',
      durationMs: 1,
      model: 'fast-chat',
    })
    const projected = routeDecisionRecord({ route }) as Record<string, unknown>
    expect(bytes({
      'gen_ai.response.model': span.attributes['gen_ai.response.model'],
      'gen_ai.system': span.attributes['gen_ai.system'],
      'gateway.route_reason': span.attributes['gateway.route_reason'],
    })).toBe(bytes({
      'gen_ai.response.model': projected.servedModel,
      'gen_ai.system': projected.provider,
      'gateway.route_reason': projected.routeReason,
    }))
    expect(span.attributes).not.toHaveProperty('gateway.region')
    expect(span.attributes).not.toHaveProperty('gateway.upstream')
  })
})

describe('the declared cache subsets', () => {
  it('the ledger row carries the enum view, byte for byte', async () => {
    const cacheHit = { usage: { inputTokens: 5, outputTokens: 2 } }
    const row = await usageRow(cacheHit)
    // The row's own signal is the served L1 entry: the projection's `servedL1`
    // input. No provider cache block was observed here.
    const usageHit = cacheDecisionRecord({ mode: 'hit', servedL1: true }).usageHit
    const expected = cacheFactsOf(await emptyScope(), usageHit, cacheHit)
    expect(row.cache?.hit).toBe(usageHit)
    expect(bytes(row.cache)).toBe(bytes(expected))
  })

  it('the span carries the layer string and its hit boolean', () => {
    const cases = [
      { layer: 'L1' as const, hit: true },
      { layer: 'L0' as const, hit: true },
      { layer: 'none' as const, hit: false },
    ]
    for (const testCase of cases) {
      const span = buildGenAiSpan({
        requestId: 'req-subset',
        startedAt: '2026-11-19T00:00:00.000Z',
        durationMs: 1,
        model: 'fast-chat',
        cacheLayer: testCase.layer,
      })
      expect(bytes({
        'gateway.cache_layer': span.attributes['gateway.cache_layer'],
        'gateway.cache_hit': span.attributes['gateway.cache_hit'],
      })).toBe(bytes({
        'gateway.cache_layer': testCase.layer,
        'gateway.cache_hit': testCase.hit,
      }))
    }
  })
})

describe('the declared billing subsets', () => {
  it('billingOf is byte-identical to the shared projection', () => {
    expect(bytes(billingOf(priced))).toBe(bytes(billingPriceOf(priced)))
    expect(bytes(billingOf(undefined))).toBe('{}')
  })

  it('the usage sink spreads exactly the projected price fields', () => {
    const price = billingOf(priced)
    expect(bytes(price)).toBe(bytes({
      skuId: 'provider-7:upstream-7:text',
      rateCardVersion: 'card-7',
      costMicros: 2_500_000,
      contractCostMicros: 2_500_000,
      currency: 'USD',
      cacheSavingsMicros: 500_000,
    }))
  })

  it('the span names the exact micros and the rate-card version', () => {
    const price = billingOf(priced)
    const span = buildGenAiSpan({
      requestId: 'req-subset',
      startedAt: '2026-11-19T00:00:00.000Z',
      durationMs: 1,
      model: 'fast-chat',
      ...(price.costMicros === undefined || price.rateCardVersion === undefined
        ? {}
        : { costMicros: price.costMicros, rateCardVersion: price.rateCardVersion }),
    })
    expect(bytes({
      'gateway.cost_micros': span.attributes['gateway.cost_micros'],
      'gateway.cost': span.attributes['gateway.cost'],
      'gateway.rate_card_version': span.attributes['gateway.rate_card_version'],
    })).toBe(bytes({
      'gateway.cost_micros': 2_500_000,
      'gateway.cost': 2.5,
      'gateway.rate_card_version': 'card-7',
    }))
  })

  it('an unpriced fact produces no cost fields on the span', () => {
    const unpriced: BillingFact = {
      skuId: 'provider-7:upstream-7:text',
      currency: 'USD',
      unpricedReason: 'no card',
    }
    const price = billingOf(unpriced)
    const span = buildGenAiSpan({
      requestId: 'req-subset',
      startedAt: '2026-11-19T00:00:00.000Z',
      durationMs: 1,
      model: 'fast-chat',
      ...(price.costMicros === undefined || price.rateCardVersion === undefined
        ? {}
        : { costMicros: price.costMicros, rateCardVersion: price.rateCardVersion }),
    })
    expect(span.attributes).not.toHaveProperty('gateway.cost')
    expect(span.attributes).not.toHaveProperty('gateway.cost_micros')
    expect(span.attributes).not.toHaveProperty('gateway.rate_card_version')
  })
})
