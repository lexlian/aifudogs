// SPDX-License-Identifier: Apache-2.0
/**
 * The control-plane side of the pricing-unit boundary.
 *
 * `/admin/catalog` is the console's only read of a model price, so this file
 * pins that both authored registry forms arrive as one per-1M shape, and that
 * a publish folds the console's edit back into the form the operator wrote.
 * A per-1K file must stay byte-stable when nobody touched its rates.
 */

import { describe, expect, it, vi } from 'vitest'
import type { Subject } from '@aifudogs/gateway-policy'
import { ControlPlaneApi } from '../src/api.ts'
import {
  normalizeCatalogPricing,
  PUBLISH_PRICING_KEYS,
  registryPricingFromConsole,
  roundDecimal,
} from '../src/catalog-pricing.ts'
import type { AdminAudit, ControlPlaneStore, GatewayBundleProjection } from '../src/index.ts'
import type { GatewayBundleApiPort } from '../src/api.ts'

const ADMIN: Subject = {
  principalId: 'admin@acme',
  principalType: 'user',
  scope: { orgId: 'acme' },
  roles: [],
}

function legacyPort(): GatewayBundleApiPort {
  return {
    current: vi.fn(async () => undefined),
    versions: vi.fn(async () => []),
    version: vi.fn(async () => undefined),
    createDraft: vi.fn(async () => ({ version: 1, state: 'draft' })),
    validate: vi.fn(async () => ({ ok: true })),
    approve: vi.fn(async () => ({})),
    activate: vi.fn(async () => ({})),
    rollback: vi.fn(async () => ({})),
    instances: vi.fn(async () => []),
    ack: vi.fn(async () => ({})),
    approvals: vi.fn(async () => []),
  }
}

function build(catalog: () => unknown, snapshot: unknown = { version: 'c', skus: [] }, reported: unknown = snapshot) {
  const store = {
    loadCatalog: vi.fn(async () => snapshot),
    loadReportedCatalog: vi.fn(async () => reported),
  } as unknown as ControlPlaneStore
  const audit = {
    append: vi.fn(async () => {}),
    query: vi.fn(async () => []),
    count: vi.fn(async () => 0),
  } as unknown as AdminAudit
  const projection: GatewayBundleProjection = {
    catalog,
  }
  const api = new ControlPlaneApi({
    store,
    audit,
    policy: {
      authorize: () => ({ allowed: true, reason: 'role_grant' }),
      effectiveScope: (_principal, orgId) => ({ orgId }),
    },
    authenticate: async () => ADMIN,
    policyBundle: () => undefined as never,
    registry: {
      current: () => ({ format: 3, alg: 'Ed25519', generation: 5, providers: [], models: [], signature: '' }),
      publish: () => ({ format: 3, alg: 'Ed25519', generation: 6, providers: [], models: [], signature: '' }),
    },
    gatewayBundle: legacyPort(),
    bundleProjection: () => projection,
  })
  return { api, store }
}

const get = (api: ControlPlaneApi, path: string) => api.handle({ method: 'GET', path, headers: {} })

describe('catalog pricing normalization (§6.2)', () => {
  it('normalizes the legacy per-1K form to canonical four-decimal per-1M rates', () => {
    expect(normalizeCatalogPricing({
      inputPer1k: 0.0025,
      outputPer1k: 0.01,
      cacheReadPer1k: 0.00025,
      cacheWritePer1k: 0.0125,
      cacheWrite5mPer1k: 0.0025,
      tiers: [{ fromInputTokens: 200_000, inputPer1k: 0.005, outputPer1k: 0.015 }],
      currency: 'USD',
    })).toEqual({
      unit: 'per1m',
      authoredUnit: 'per1k',
      input: 2.5,
      output: 10,
      cacheRead: 0.25,
      cacheWrite: 12.5,
      cacheWrite5m: 2.5,
      tiers: [{ fromInputTokens: 200_000, input: 5, output: 15 }],
      currency: 'USD',
    })
  })

  it('reads a per-1M authored block as itself, and a per-1K rates block by multiplying', () => {
    expect(normalizeCatalogPricing({ unit: 'per1m', rates: { input: 2.5, output: 10 } })).toEqual({
      unit: 'per1m', authoredUnit: 'per1m', input: 2.5, output: 10,
    })
    expect(normalizeCatalogPricing({ unit: 'per1k', rates: { input: 0.0025, output: 0.01 } })).toEqual({
      unit: 'per1m', authoredUnit: 'per1k', input: 2.5, output: 10,
    })
  })

  it('folds a per-1M publish back into the authored form without losing the four decimals', () => {
    const rates = { input: 2.35, output: 10, cacheRead: 0.25 }
    expect(registryPricingFromConsole({ unit: 'per1m', authoredUnit: 'per1m', ...rates })).toEqual({
      unit: 'per1m',
      rates,
    })
    const legacy = registryPricingFromConsole({ authoredUnit: 'per1k', ...rates })
    expect(legacy).toEqual({ inputPer1k: 0.00235, outputPer1k: 0.01, cacheReadPer1k: 0.00025 })
    // The fold-back is the inverse of normalization for every stored decimal.
    expect(normalizeCatalogPricing(legacy)).toEqual({ unit: 'per1m', authoredUnit: 'per1k', ...rates })
  })

  it('folds tiers and currencies with the rates', () => {
    const folded = registryPricingFromConsole({
      unit: 'per1m',
      authoredUnit: 'per1m',
      input: 2.5,
      output: 10,
      currency: 'USD',
      billingCurrency: 'CNY',
      tiers: [{ fromInputTokens: 200_000, input: 5, output: 15, reasoning: 15 }],
    })
    expect(folded).toEqual({
      unit: 'per1m',
      rates: {
        input: 2.5,
        output: 10,
        tiers: [{ fromInputTokens: 200_000, input: 5, output: 15, reasoning: 15 }],
      },
      currency: 'USD',
      billingCurrency: 'CNY',
    })
  })

  it('accepts both forms in the publish key whitelist', () => {
    expect(PUBLISH_PRICING_KEYS).toContain('inputPer1k')
    expect(PUBLISH_PRICING_KEYS).toContain('input')
    expect(PUBLISH_PRICING_KEYS).toContain('authoredUnit')
    expect(PUBLISH_PRICING_KEYS).toContain('rates')
  })

  it('normalizes every catalog model on the wire, including mixed authored forms', async () => {
    const { api } = build(() => ({
      version: 'c',
      skus: [],
      models: [
        {
          id: 'legacy',
          pricing: { inputPer1k: 0.0025, outputPer1k: 0.01, cacheReadPer1k: 0.00025 },
        },
        { id: 'form-b', pricing: { unit: 'per1m', rates: { input: 3, output: 12 } } },
        { id: 'unpriced', capabilities: ['chat'] },
      ],
    }))
    const body = (await get(api, '/admin/catalog')).body as {
      models: Array<Record<string, unknown>>
    }
    const models = new Map(body.models.map(model => [model['id'], model]))
    expect(models.get('legacy')?.['pricing']).toEqual({
      unit: 'per1m', authoredUnit: 'per1k', input: 2.5, output: 10, cacheRead: 0.25,
    })
    expect(models.get('form-b')?.['pricing']).toEqual({
      unit: 'per1m', authoredUnit: 'per1m', input: 3, output: 12,
    })
    expect(models.get('unpriced')).not.toHaveProperty('pricing')
  })
})

/**
 * The console's rounding is the registry's rounding. Both copies derive the
 * digits from the shortest round-trip decimal string so an authored half is a
 * half; `toFixed(24)` exposed the binary double and rounded it down.
 */
describe('roundDecimal rounds decimal halves up [pricing-round-half]', () => {
  it('keeps non-finite and whole-unit rates exact', () => {
    expect(roundDecimal(Number.POSITIVE_INFINITY, 7)).toBe(Number.POSITIVE_INFINITY)
    expect(roundDecimal(Number.NaN, 7)).toBe(Number.NaN)
    expect(roundDecimal(10, 4)).toBe(10)
    expect(roundDecimal(2.3456, 3)).toBe(2.346)
  })

  it('rounds an exact half at the eighth decimal up, including the carry', () => {
    expect(roundDecimal(0.00000005, 7)).toBe(0.0000001)
    expect(roundDecimal(1.00000005, 7)).toBe(1.0000001)
    expect(roundDecimal(0.99999995, 7)).toBe(1)
  })

  it('rounds a decimal half up where the binary double sits below it', () => {
    expect(roundDecimal(2.675, 2)).toBe(2.68)
  })

  it('mirrors an exact half away from zero for a negative rate', () => {
    expect(roundDecimal(-0.00000005, 7)).toBe(-0.0000001)
  })

  it('still sends a value just below or above a half its own way', () => {
    expect(roundDecimal(0.0000000499999999999, 7)).toBe(0)
    expect(roundDecimal(0.0000000499, 7)).toBe(0)
    expect(roundDecimal(0.0000000501, 7)).toBe(0.0000001)
    expect(roundDecimal(0.0000000599, 7)).toBe(0.0000001)
  })

  it('applies the half-up rule to the per-1K fold and the per-1M normalization', () => {
    // Fold: a per-1M edit ÷ 1000 lands on a seventh-decimal half.
    expect(registryPricingFromConsole({ authoredUnit: 'per1k', input: 0.00015 })).toEqual({
      inputPer1k: 0.0000002,
    })
    expect(registryPricingFromConsole({ authoredUnit: 'per1k', input: 999.99995 })).toEqual({
      inputPer1k: 1,
    })
    expect(registryPricingFromConsole({ authoredUnit: 'per1k', input: -0.00015 })).toEqual({
      inputPer1k: -0.0000002,
    })
    // Normalize: a per-1K authored rate × 1000 lands on a fourth-decimal half.
    expect(normalizeCatalogPricing({ inputPer1k: 0.00000065 })).toEqual({
      unit: 'per1m',
      authoredUnit: 'per1k',
      input: 0.0007,
    })
  })
})

/**
 * The read that feeds the console attaches the SKU the card bills,
 * completes the built-in mock, and keeps the honest freshness flag. The price
 * half of a Revert has its own route so it works with no bundle service.
 */
describe('catalog read provenance (§8.4, §9, §10.5)', () => {
  it('attaches a primary-target SKU to each model for the effective-rate column', async () => {
    const { api } = build(() => ({
      generatedAt: '2026-11-28T00:00:00Z',
      models: [{
        id: 'gpt-4o',
        state: 'active',
        capabilities: ['chat'],
        targets: [
          { provider: 'openai', model: 'gpt-4o-2024-08-06', snapshot: 'snap-7', region: 'us-east-1', weight: 1 },
          { provider: 'azure', weight: 1 },
        ],
      }],
      providers: [],
      rateCard: null,
    }))
    const body = (await get(api, '/admin/catalog')).body as {
      models: Array<Record<string, unknown>>
    }
    expect(body.models[0]?.['sku']).toBe('openai:gpt-4o-2024-08-06:snap-7:us-east-1:text')
  })

  it('keeps reported per-model price owners when the bundle projection replaces the rows', async () => {
    const { api } = build(
      () => ({
        generatedAt: '2026-11-28T00:00:00Z',
        models: [
          { id: 'registry-model', state: 'active', targets: [{ provider: 'mock', weight: 1 }] },
          { id: 'unreported-model', state: 'active', targets: [{ provider: 'mock', weight: 1 }] },
        ],
        providers: [],
        rateCard: null,
      }),
      { version: 'c', skus: [] },
      {
        models: [
          { id: 'registry-model', priceSource: 'registry', priceSourceId: 'local-dev' },
          { id: 'unreported-model', priceSource: 'registry' },
        ],
      },
    )
    const body = (await get(api, '/admin/catalog')).body as {
      models: Array<Record<string, unknown>>
    }
    const models = new Map(body.models.map(model => [model['id'], model]))
    expect(models.get('registry-model')?.['priceSourceId']).toBe('local-dev')
    expect(models.get('unreported-model')).not.toHaveProperty('priceSourceId')
  })

  it('completes the built-in mock provider without exempting a real one', async () => {
    const { api } = build(() => ({
      generatedAt: '2026-11-28T00:00:00Z',
      models: [],
      providers: [{ id: 'mock', protocol: 'openai' }, { id: 'openai', protocol: 'openai' }],
      rateCard: null,
    }))
    const body = (await get(api, '/admin/catalog')).body as {
      providers: Array<Record<string, unknown>>
    }
    const mock = body.providers.find(provider => provider['id'] === 'mock')
    expect(mock?.['baseUrl']).toBe('http://127.0.0.1/mock/v1')
    expect(mock?.['credentialRef']).toBe('MOCK_API_KEY')
    const real = body.providers.find(provider => provider['id'] === 'openai')
    expect(real).not.toHaveProperty('baseUrl')
    expect(real).not.toHaveProperty('credentialRef')
  })

  it('keeps a stale catalog flag reported by either side of the merge', async () => {
    const { api } = build(
      () => ({ models: [], providers: [], catalog: { source: 'upstream', stale: true, fetchedAt: '2026-11-20T00:00:00Z' } }),
      { models: [], providers: [], catalog: { stale: false, ageSeconds: 900 } },
    )
    const body = (await get(api, '/admin/catalog')).body as {
      catalog: Record<string, unknown>
    }
    expect(body.catalog).toMatchObject({ source: 'upstream', stale: true, ageSeconds: 900 })
  })

  it('reads the active price section for a Revert even without a bundle service', async () => {
    const { api } = build(
      () => ({ generation: 7, rateCard: { version: 'card-4', skus: { 'openai:gpt-4o:-:-:text': {} } }, catalog: { source: 'upstream', fetchedAt: '2026-11-27T06:00:00Z', stale: false } }),
      { version: 'c', skus: [] },
    )
    const response = await get(api, '/admin/price-catalog')
    expect(response.status).toBe(200)
    expect(response.body).toEqual({
      generation: 7,
      source: 'upstream',
      fetchedAt: '2026-11-27T06:00:00Z',
      stale: false,
      skus: ['openai:gpt-4o:-:-:text'],
    })
  })

  it('serves the runtime report as the price section in legacy mode', async () => {
    const { api } = build(
      () => undefined,
      { generation: 3, rateCard: { skus: { a: {}, b: {} } }, catalog: { source: 'runtime' } },
    )
    const body = (await get(api, '/admin/price-catalog')).body as Record<string, unknown>
    expect(body).toEqual({ generation: 3, source: 'runtime', skus: ['a', 'b'] })
  })
})
