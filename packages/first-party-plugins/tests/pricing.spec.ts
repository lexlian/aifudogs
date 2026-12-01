// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  billingFacts,
  compressionFacts,
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
  setCompressionFacts,
} from '@aifudogs/gateway-plugin'
import type { BillingFacts, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import type { RateCard } from '@aifudogs/gateway-accounting'
import { classesFromCanonical, costOf, counterfactualMicros, priceClasses } from '@aifudogs/gateway-accounting'
import { pricingPlugin } from '../src/index.ts'

/**
 * The `complete` phase pricing step.
 *
 * The provider's usage block is the billing truth; a request that never
 * received one is an estimate and stays unpriced. The result is a typed fact
 * the HTTP layer merges into the ledger row.
 */

const principal: Principal = { tenant: 'acme', principalId: 'tester', roles: [] }

/** A card whose rates make the arithmetic exact and visible. */
const card: RateCard = {
  version: 'card-1',
  validFrom: '1970-01-01T00:00:00Z',
  skus: {
    'mock:mock-chat:-:-:text': { inputPer1M: 1_000_000, outputPer1M: 2_000_000 },
  },
}

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [],
    stream: false,
    metadata: new Map(),
    route: { model: 'mock-chat', provider: 'mock' },
    ...overrides,
  }
}

/** Run the complete phase over one request and return the scope. */
async function price(
  parsed: GatewayRequest,
  options: {
    rateFor?: (sku: string) => RateCard | undefined
    /** Seed facts the earlier phases would have written, before pricing runs. */
    seed?: (scope: RequestScope) => void
  } = {},
) {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(pricingPlugin({
    rateFor: options.rateFor ?? (sku => (card.skus[sku] === undefined ? undefined : card)),
    now: () => new Date('2026-11-11T00:00:00Z'),
  }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  options.seed?.(handle.scope)
  await runtime.run(handle.scope, parsed, ['complete'])
  return handle.scope
}

/** Seed the compression fact the way the `compress` phase would. */
function seedCompression(scope: RequestScope, tokensBefore: number, tokensAfter: number, applied = true): void {
  setCompressionFacts(scope, { applied, stage: 'extractive', tokensBefore, tokensAfter })
}

/** The SKU the default rule prices for the fixture request. */
const SKU = 'mock:mock-chat:-:-:text'

describe('the pricing step', () => {
  it('prices the provider usage block and stamps the card version', async () => {
    const scope = await price(request({ usage: { inputTokens: 3, outputTokens: 6 } }))
    // 3 × 1,000,000 + 6 × 2,000,000 micros per token = 15 USD.
    expect(billingFacts(scope)).toEqual({
      costMicros: 15_000_000,
      listMicros: 15_000_000,
      effectiveMicros: 15_000_000,
      serviceTier: 'sync',
      rateCardVersion: 'card-1',
      skuId: 'mock:mock-chat:-:-:text',
      currency: 'USD',
    })
  })

  it('records a CNY billing list in CNY, from the card to the row (§6.6)', async () => {
    const cnyCard: RateCard = {
      version: 'card-cny',
      validFrom: '1970-01-01T00:00:00Z',
      skus: { [SKU]: { currency: 'CNY', inputPer1M: 6_700_000, outputPer1M: 13_400_000 } },
    }
    const scope = await price(
      request({ usage: { inputTokens: 1, outputTokens: 0 } }),
      { rateFor: () => cnyCard },
    )
    const facts = billingFacts(scope)
    expect(facts).toMatchObject({ currency: 'CNY', costMicros: 6_700_000 })
    expect(costOf(facts!).contract).toEqual({ micros: 6_700_000, currency: 'CNY' })
  })

  it('leaves a request with no provider usage unpriced (AP3)', async () => {
    // An absent usage block means the record is an estimate; pricing it would
    // turn a self-counted number into a charge.
    const scope = await price(request())
    expect(billingFacts(scope)).toBeUndefined()
  })

  it('fails open on an unpriced SKU and records why', async () => {
    const scope = await price(request({
      model: 'unpriced',
      usage: { inputTokens: 10, outputTokens: 10 },
      route: { model: 'unpriced', provider: 'mock' },
    }))
    const facts = billingFacts(scope) as (BillingFacts & { unpricedReason?: string }) | undefined
    expect(facts?.unpricedReason).toMatch(/no rate card prices SKU "mock:unpriced:-:-:text"/)
    // No cost is fabricated: an unpriced row stays uncosted.
    expect(facts?.costMicros).toBeUndefined()
    expect(scope.degradations.some(entry => entry.plugin === 'pricing.rate-card')).toBe(true)
  })

  it('prices the served model, not the requested name', async () => {
    const scope = await price(request({
      model: 'tier-fast',
      usage: { inputTokens: 1, outputTokens: 0 },
      route: { model: 'mock-chat', provider: 'mock' },
    }))
    // The requested tier name is not on the card; the model the route dialled is.
    expect(billingFacts(scope)?.skuId).toBe('mock:mock-chat:-:-:text')
    expect(billingFacts(scope)?.costMicros).toBe(1_000_000)
  })

  it('does not fall back to the requested model when the served model is unpriced', async () => {
    const scope = await price(request({
      // The requested id has a card; the served model does not.
      model: 'mock-chat',
      usage: { inputTokens: 10, outputTokens: 0 },
      route: { model: 'gpt-4o-2026-01-01', provider: 'mock' },
    }))
    const facts = billingFacts(scope) as (BillingFacts & { unpricedReason?: string }) | undefined
    expect(facts?.skuId).toBe('mock:gpt-4o-2026-01-01:-:-:text')
    expect(facts?.costMicros).toBeUndefined()
    expect(facts?.unpricedReason).toMatch(/served model "gpt-4o-2026-01-01".*requested "mock-chat"/)
    expect(scope.degradations.some(entry => entry.plugin === 'pricing.rate-card')).toBe(true)
  })

  it('applies the contract and tenant multipliers in order', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(pricingPlugin({
      rateFor: () => card,
      overrides: { contractDiscount: 0.1, tenantDiscount: 0.5 },
      now: () => new Date('2026-11-11T00:00:00Z'),
    }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request({ usage: { inputTokens: 10, outputTokens: 0 } }), ['complete'])
    // 10 USD list → 9 after the contract → 4.5 after the tenant override.
    expect(billingFacts(handle.scope)?.costMicros).toBe(4_500_000)
  })

  it('prices the live-zone delta as a counterfactual estimate (AP3)', async () => {
    const usage = { inputTokens: 3, outputTokens: 6 }
    const scope = await price(request({ usage }), {
      seed: s => seedCompression(s, 13, 10), // delta = 3 input tokens
    })
    // The estimate is exactly the difference of two `priceClasses` calls on
    // the same card, SKU and overrides: the real classes vs the same classes
    // with the removed live-zone tokens added to the billed input class.
    const classes = classesFromCanonical(usage)
    const priced = priceClasses(classes, SKU, card, {})
    const uncompressed = priceClasses({ ...classes, input: classes.input + 3 }, SKU, card, {})
    expect(compressionFacts(scope)?.estimatedSavedMicros).toBe(
      uncompressed.contract.micros - priced.contract.micros,
    )
    // 3 input tokens × 1,000,000 micros = 3,000,000 micro-USD.
    expect(compressionFacts(scope)?.estimatedSavedMicros).toBe(3_000_000)
  })

  it('prices an identity counterfactual at zero', () => {
    const classes = classesFromCanonical({ inputTokens: 3, outputTokens: 6 })
    const priced = priceClasses(classes, SKU, card, {})
    // An unchanged class set has no gap with the already-priced row.
    expect(counterfactualMicros(priced, classes, c => c, SKU, card, {})).toBe(0)
  })

  it('yields each shipped counterfactual through the helper', () => {
    const classes = classesFromCanonical({ inputTokens: 3, outputTokens: 6 })
    const priced = priceClasses(classes, SKU, card, {})
    // The compression transform: the live-zone delta billed as input.
    // 3 removed tokens × 1,000,000 micros = 3,000,000 micro-USD.
    expect(counterfactualMicros(
      priced,
      classes,
      c => ({ ...c, input: c.input + 3 }),
      SKU,
      card,
      {},
    )).toBe(3_000_000)

    // The cache transform: the same cache-read/write tokens billed as ordinary
    // input. With free cache reads, 3 tokens cost 3,000,000 micros uncached.
    const cacheCard: RateCard = {
      version: 'card-cache',
      validFrom: '1970-01-01T00:00:00Z',
      skus: {
        [SKU]: { inputPer1M: 1_000_000, outputPer1M: 2_000_000, cacheReadPer1M: 0 },
      },
    }
    const cached = classesFromCanonical({ inputTokens: 0, outputTokens: 6, cacheReadTokens: 3 })
    const cachedPriced = priceClasses(cached, SKU, cacheCard, {})
    expect(counterfactualMicros(
      cachedPriced,
      cached,
      c => ({
        ...c,
        input: c.input + c.cacheRead + c.cacheWrite,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWriteTtls: [],
      }),
      SKU,
      cacheCard,
      {},
    )).toBe(3_000_000)
  })

  it('leaves the estimate absent when compression did not apply', async () => {
    const scope = await price(request({ usage: { inputTokens: 3, outputTokens: 6 } }), {
      seed: s => seedCompression(s, 13, 10, false),
    })
    expect(compressionFacts(scope)?.estimatedSavedMicros).toBeUndefined()
  })

  it('leaves the estimate absent for a zero/negative delta', async () => {
    const scope = await price(request({ usage: { inputTokens: 3, outputTokens: 6 } }), {
      seed: s => seedCompression(s, 10, 10),
    })
    expect(compressionFacts(scope)?.estimatedSavedMicros).toBeUndefined()
  })

  it('leaves the estimate absent when no card prices the row', async () => {
    const scope = await price(request({ usage: { inputTokens: 3, outputTokens: 6 } }), {
      rateFor: () => undefined,
      seed: s => seedCompression(s, 13, 10),
    })
    expect(compressionFacts(scope)?.estimatedSavedMicros).toBeUndefined()
    // No card still means no fabricated cost.
    expect(billingFacts(scope)?.costMicros).toBeUndefined()
  })

  it('never changes the billed cost fields with a compression estimate', async () => {
    const usage = { inputTokens: 3, outputTokens: 6 }
    const billed = await price(request({ usage }))
    const withEstimate = await price(request({ usage }), {
      seed: s => seedCompression(s, 13, 10),
    })
    // The estimate lives only on the compression facts: billing facts are
    // identical whether or not compression ran (no double counting, AP3).
    expect(billingFacts(withEstimate)).toEqual(billingFacts(billed))
    expect(billingFacts(withEstimate)).toEqual({
      costMicros: 15_000_000,
      listMicros: 15_000_000,
      effectiveMicros: 15_000_000,
      serviceTier: 'sync',
      rateCardVersion: 'card-1',
      skuId: SKU,
      currency: 'USD',
    })
  })
})
