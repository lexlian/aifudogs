// SPDX-License-Identifier: Apache-2.0
/**
 * The sync response is server-shaped; the matrix reads the console's view
 * model. Prove the adapter keeps provenance and the calculated-list rate
 * instead of silently dropping the fields the chips and tooltips need.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  catalogItemOf, readPriceCatalogDocument, saveCatalogDraft, serverItemOf, syncPriceCatalog,
} from '../src/lib/pricing-catalog-api.ts'
import type { ServerPriceCatalogItem } from '../src/lib/pricing-catalog-api.ts'
import { OPERATIONS } from '../src/lib/generated/operations.ts'

const hoisted = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('../src/lib/api.ts', () => ({
  request: hoisted.request,
  signalOptions: () => ({}),
}))

beforeEach(() => hoisted.request.mockReset())

describe('the catalog wire adapter', () => {
  it('maps a server item into the model, currency and chip labels the matrix renders', () => {
    const raw: ServerPriceCatalogItem = {
      sku: 'local:mock-chat',
      modelId: 'mock-chat',
      billingCurrency: 'USD',
      lists: {
        USD: {
          currency: 'USD', origin: 'website', sourceId: 'upstream@USD',
          rates: { input: 2.5, output: 5 }, version: 'v9', digest: 'sha256:abc', pinned: true,
        },
        CNY: {
          currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD',
          rates: { input: 16.75 },
          calculatedFrom: { sourceId: 'upstream@USD', currency: 'USD', rate: 6.7, asOf: '2026-11-27' },
        },
      },
    }
    const item = catalogItemOf(raw)
    expect(item.id).toBe('mock-chat')
    expect(item.sku).toBe('local:mock-chat')
    expect(item.billingCurrency).toBe('USD')
    expect(item.state).toBe('same')
    expect(item.lists.USD?.origin).toBe('upstream')
    expect(item.lists.USD?.version).toBe('v9')
    expect(item.lists.USD?.pinned).toBe(true)
    expect(item.lists.CNY?.origin).toBe('calculated')
    expect(item.lists.CNY?.calculatedFrom).toEqual({ from: 'USD', rate: 6.7, asOf: '2026-11-27' })
  })

  it('joins the reported model bundle state without changing the local draft state', () => {
    const raw: ServerPriceCatalogItem = {
      sku: 'local:mock-chat', modelId: 'mock-chat', billingCurrency: 'USD', lists: {},
    }
    expect(catalogItemOf(raw).bundleState).toBeUndefined()
    const drafted = catalogItemOf(raw, 'drafted')
    expect(drafted.state).toBe('same')
    expect(drafted.bundleState).toBe('drafted')
    expect(catalogItemOf(raw, 'active').bundleState).toBe('active')
  })

  it('round-trips a view-model edit back to the validated server shape', () => {
    const raw: ServerPriceCatalogItem = {
      sku: 'local:mock-chat', modelId: 'mock-chat', billingCurrency: 'CNY',
      lists: {
        CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 16.75 } },
      },
    }
    const view = catalogItemOf(raw)
    expect(serverItemOf(view)).toEqual(raw)
  })

  it('maps the authored document read into view-model items with their provenance intact', async () => {
    const raw: ServerPriceCatalogItem = {
      sku: 'local:mock-chat', modelId: 'mock-chat', billingCurrency: 'CNY',
      lists: {
        CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 16.75 } },
        USD: {
          currency: 'USD', origin: 'calculated', sourceId: 'contract-2026@CNY', rates: { input: 2.5 },
          calculatedFrom: { sourceId: 'contract-2026@CNY', currency: 'CNY', rate: 6.7, asOf: '2026-11-27' },
        },
      },
    }
    hoisted.request.mockResolvedValueOnce({ activeGeneration: 9, loadedGeneration: 9, items: [raw] })
    const read = await readPriceCatalogDocument()
    expect(read.activeGeneration).toBe(9)
    expect(read.items?.[0]).toMatchObject({
      id: 'mock-chat',
      lists: {
        CNY: { origin: 'contract', sourceId: 'contract-2026' },
        USD: { origin: 'calculated', sourceId: 'contract-2026@CNY', calculatedFrom: { from: 'CNY', rate: 6.7 } },
      },
    })
    // Bundle state is joined by the screen, never guessed by the adapter.
    expect(read.items?.[0]?.bundleState).toBeUndefined()
  })

  it('maps file-authored lists to the contract chip and keeps a missing list missing', () => {
    const item = catalogItemOf({
      sku: 'local:contract-model',
      modelId: 'contract-model',
      billingCurrency: 'CNY',
      lists: {
        CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 3 } },
      },
    })
    expect(item.lists.CNY?.origin).toBe('contract')
    expect(item.lists.USD).toBeUndefined()
  })

  it('posts all three sync gestures with their exact flags and keeps the server counts', async () => {
    const body = { convert: true, overwriteProtected: true, skus: ['alpha', 'beta'] }
    hoisted.request.mockResolvedValueOnce({ kept: 4, converted: 3, skippedPins: 1, firstPrice: [], items: [] })
    const result = await syncPriceCatalog(body)
    expect(hoisted.request).toHaveBeenCalledWith(OPERATIONS.syncPriceCatalog, {}, body, {})
    expect(result).toMatchObject({ kept: 4, converted: 3, skippedPins: 1, firstPrice: [] })
    // The safe gesture still sends both flags explicitly; no field is omitted
    // and the secondary buttons never escalate to an overwrite.
    hoisted.request.mockResolvedValueOnce({ kept: 4, converted: 0 })
    await syncPriceCatalog({ convert: false, overwriteProtected: false })
    expect(hoisted.request.mock.calls.at(-1)?.[2]).toEqual({ convert: false, overwriteProtected: false })
  })

  it('saves a calculated list with the source-currency suffix and quote, never a rate suffix', async () => {
    hoisted.request.mockResolvedValueOnce({ generation: 12, count: 1 })
    const item = catalogItemOf({
      sku: 'minimax:m3', modelId: 'minimax-m3', billingCurrency: 'CNY',
      lists: {
        CNY: {
          currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@USD', rates: { input: 2.01 },
          calculatedFrom: { sourceId: 'genai-prices', currency: 'USD', rate: 6.7, asOf: '2026-11-27' },
        },
      },
    })
    await saveCatalogDraft([item])
    expect(hoisted.request).toHaveBeenCalledWith(OPERATIONS.savePriceCatalogDraft, {}, {
      items: [{
        sku: 'minimax:m3', modelId: 'minimax-m3', billingCurrency: 'CNY',
        lists: {
          CNY: {
            currency: 'CNY', origin: 'calculated', sourceId: 'genai-prices@USD', rates: { input: 2.01 },
            calculatedFrom: { sourceId: 'genai-prices@USD', currency: 'USD', rate: 6.7, asOf: '2026-11-27' },
          },
        },
      }],
    }, {})
  })
})
