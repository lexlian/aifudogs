// SPDX-License-Identifier: Apache-2.0
/**
 * The pricing settings / source-library / sync backend.
 *
 * The properties here are the ones the console and the invoice both depend on:
 * config seeds but a console override wins; a source that was never acquired
 * reports `null`, not `0`; a safe sync never overwrites a pin; conversion
 * freezes one rate in a `calculated` list; and the first price a model ever
 * has is adopted as its billing currency. Nothing here publishes.
 */

import { describe, expect, it } from 'vitest'
import {
  compilePriceCatalogSection,
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  PricingCatalogService,
  PublishInProgressError,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type {
  PriceCatalog,
  PriceSourceDocument,
  PriceSourceDocumentReader,
  RegistryModelRef,
} from '@aifudogs/gateway-control'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import type { PriceCatalogItem } from '@aifudogs/gateway-accounting'

const scope = { orgId: 'acme' }
const NOW = new Date('2026-11-28T10:00:00.000Z')

/** The config seed: USD authors, CNY is the global currency at 6.7. */
const seed = {
  currency: 'CNY',
  currencies: ['USD', 'CNY'],
  baseCurrency: 'USD',
  exchange: { CNY: 6.7 },
  asOf: '2026-11-20',
}

/** A parsed source document with two priced SKUs. */
function document(overrides: Partial<PriceSourceDocument> = {}): PriceSourceDocument {
  const model = (sku: string, inputPer1M: number) => ({
    sku,
    providerId: 'openai',
    modelId: sku,
    cards: [{
      version: 'v1',
      validFrom: '2026-01-01T00:00:00.000Z',
      skus: { [sku]: { inputPer1M, outputPer1M: inputPer1M * 2 } },
    }],
  })
  const models = [model('alpha', 1.23456), model('beta', 0.5)]
  const catalog: PriceCatalog = {
    source: 'seed',
    models,
    skus: models.map(entry => entry.sku),
    skipped: [],
    find: sku => models.find(entry => entry.sku === sku),
    cardAt: () => { throw new Error('not used by sync') },
  }
  return {
    sourceId: 'seed',
    currency: 'USD',
    catalog,
    version: 'v1',
    digest: 'sha256:abc',
    fetchedAt: '2026-11-27T06:00:00.000Z',
    ...overrides,
  }
}

/** A source document keyed by upstream model ids, including case variants. */
function documentWithModelIds(modelIds: readonly string[]): PriceSourceDocument {
  const models = modelIds.map((modelId, index) => {
    const sku = `openai:${modelId}:-:-:text`
    return {
      sku,
      providerId: 'openai',
      modelId,
      cards: [{
        version: 'v1',
        validFrom: '2026-01-01T00:00:00.000Z',
        skus: { [sku]: { inputPer1M: index + 1, outputPer1M: (index + 1) * 2 } },
      }],
    }
  })
  const catalog: PriceCatalog = {
    source: 'seed',
    models,
    skus: models.map(entry => entry.sku),
    skipped: [],
    find: sku => models.find(entry => entry.sku === sku),
    cardAt: () => { throw new Error('not used by source reads') },
  }
  return {
    sourceId: 'seed', currency: 'USD', catalog, version: 'v1', digest: 'sha256:abc',
    fetchedAt: '2026-11-27T06:00:00.000Z',
  }
}

/** The reader seam: a fresh document for every sync. */
function reader(
  doc: PriceSourceDocument | undefined,
  ensure?: (sourceId: string) => Promise<void>,
): PriceSourceDocumentReader {
  return ensure === undefined ? { read: async () => doc } : { read: async () => doc, ensure }
}

const registry: readonly RegistryModelRef[] = [
  { sku: 'alpha', modelId: 'alpha' },
  { sku: 'beta', modelId: 'beta', billingCurrency: 'USD' },
]

interface SetupOptions {
  readonly doc?: PriceSourceDocument | undefined
  readonly publishing?: () => boolean
  readonly exchange?: Readonly<Record<string, number>> | undefined
  readonly registryModels?: readonly RegistryModelRef[] | undefined
  readonly ensure?: (sourceId: string) => Promise<void>
}

/** A second service over the same store, so a write is visible to the next read. */
function serviceOf(store: ControlPlaneStore, options: SetupOptions = {}): PricingCatalogService {
  return new PricingCatalogService({
    store,
    seed: { ...seed, ...('exchange' in options ? { exchange: options.exchange } : {}) },
    sources: [
      { id: 'upstream', kind: 'website', loader: 'genai-prices', currency: 'USD' },
      { id: 'backup', kind: 'file', loader: 'genai-prices', currency: 'USD' },
      { id: 'extra', kind: 'registry', loader: 'registry', currency: 'USD' },
    ],
    defaultSourceId: 'upstream',
    reader: reader('doc' in options ? options.doc : document(), options.ensure),
    registryModels: async () => options.registryModels ?? registry,
    ...(options.publishing === undefined ? {} : { publishing: options.publishing }),
    now: () => NOW,
  })
}

/** A migrated store and a service with a pinned clock. */
async function setup(options: SetupOptions = {}) {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, { now: () => NOW })
  return { store, service: serviceOf(store, options) }
}

/** Write a draft straight into the store, so a sync can meet a protected list. */
async function seedDraft(store: ControlPlaneStore, items: readonly PriceCatalogItem[]) {
  await store.savePriceCatalogDraft(scope, { source: 'seed', generation: 4, items }, 4, 'admin@acme')
}

describe('pricing settings', () => {
  it('reads the config seed before any console override', async () => {
    const { service } = await setup()
    expect(await service.settings(scope)).toEqual({
      currency: 'CNY',
      currencies: ['USD', 'CNY'],
      baseCurrency: 'USD',
      exchange: 6.7,
      source: 'config',
      asOf: '2026-11-20',
    })
  })

  it('persists a console override and keeps it across a new service instance', async () => {
    const first = await setup()
    const updated = await first.service.updateSettings(scope, { exchange: 7.2 }, 'admin@acme')
    expect(updated.exchange).toBe(7.2)
    expect(updated.source).toBe('manual')
    expect(updated.setBy).toBe('admin@acme')

    const second = serviceOf(first.store)
    expect((await second.settings(scope)).exchange).toBe(7.2)
  })

  it('changes only the currency when no rate is supplied', async () => {
    const { service } = await setup()
    const updated = await service.updateSettings(scope, { currency: 'USD' }, 'admin@acme')
    expect(updated.currency).toBe('USD')
    expect(updated.exchange).toBeUndefined()
    expect(updated.source).toBe('none')
  })

  it('refuses an exchange that is not a positive number', async () => {
    const { service } = await setup()
    await expect(service.updateSettings(scope, { exchange: -1 }, 'admin@acme')).rejects.toThrow(/positive number/)
  })
})

describe('price source library', () => {
  it('reports null counts for a source that was never acquired and 0 for an empty one', async () => {
    const { store, service } = await setup({ doc: undefined })
    const sources = (await service.sources(scope)).sources
    // Only the declared sources are listed; there is no synthetic `seed` row.
    expect(sources.map(source => source.id)).toEqual(['upstream', 'backup', 'extra'])
    expect(sources[0]).toMatchObject({ state: 'inactive', health: 'never', selected: true, models: null, prices: null })

    await store.recordPriceSourceFetch(scope, {
      sourceId: 'upstream',
      kind: 'website',
      loader: 'genai-prices',
      outcome: 'updated',
      fetchedAt: NOW.toISOString(),
    }, {
      sourceId: 'upstream',
      kind: 'website',
      loader: 'genai-prices',
      version: 'v1',
      digest: 'sha256:abc',
      bytes: 10,
      fetchedAt: NOW.toISOString(),
      checkedAt: NOW.toISOString(),
      outcome: 'updated',
    })
    const after = (await service.sources(scope)).sources[0]!
    expect(after.state).toBe('active')
    expect(after.health).toBe('live')
    expect(after.models).toBe(0)
    expect(after.prices).toBe(0)
    expect(after.lastUpdate).toBe(NOW.toISOString())
  })

  it('marks the configured default source and moves the mark with a persisted choice', async () => {
    const { store, service } = await setup({ doc: undefined })
    const before = (await service.sources(scope)).sources
    expect(before.find(source => source.id === 'upstream')?.selected).toBe(true)
    await service.activate(scope, 'backup', 'admin@acme')
    const after = (await service.sources(scope)).sources
    expect(after.find(source => source.id === 'upstream')?.selected).toBe(false)
    expect(after.find(source => source.id === 'backup')?.selected).toBe(true)
    // A fresh service over the same store sees the persisted choice.
    expect((await serviceOf(store).sources(scope)).sources.find(source => source.id === 'backup')?.selected).toBe(true)
  })

  it('activates a source and names the previous selection once', async () => {
    const { service } = await setup()
    expect(await service.activate(scope, 'upstream', 'admin@acme')).toEqual({
      sourceId: 'upstream', generation: 0,
    })
    expect(await service.activate(scope, 'upstream', 'admin@acme')).toEqual({
      sourceId: 'upstream', generation: 0,
    })
    // Switching back to the configured default is not an authored change;
    // switching from one alternate to another names the previous selection.
    await service.activate(scope, 'backup', 'admin@acme')
    const changed = await service.activate(scope, 'extra', 'admin@acme')
    expect(changed.sourceId).toBe('extra')
    expect(changed.authoredFrom).toBe('backup')
    expect((await service.sources(scope)).sources[1]!.selected).toBe(false)
    expect((await service.sources(scope)).sources[2]!.selected).toBe(true)
  })

  it('refuses an unknown source', async () => {
    const { service } = await setup()
    await expect(service.activate(scope, 'nope', 'admin@acme')).rejects.toThrow(/unknown price source/)
  })
})

describe('source document reads', () => {
  it('returns a model rates from the named source in the document currency', async () => {
    const { service } = await setup()
    expect(await service.sourceRates(scope, 'upstream', 'alpha')).toEqual({
      sourceId: 'upstream', sku: 'alpha', currency: 'USD', state: 'priced', kind: 'website',
      version: 'v1', digest: 'sha256:abc',
      rates: { input: 1.2346, output: 2.4691 },
    })
  })

  it('reports an absent SKU as unpriced, never as free', async () => {
    const { service } = await setup()
    await expect(service.sourceRates(scope, 'upstream', 'missing')).resolves.toMatchObject({ state: 'unpriced', currency: 'USD' })
  })

  it('searches with the configured upstream model id, not the registry SKU', async () => {
    const { service } = await setup({
      doc: documentWithModelIds(['GPT-4o']),
      registryModels: [{ sku: 'openai:gpt-4o:-:-:text', modelId: 'GPT-4o' }],
    })
    await expect(service.sourceRates(scope, 'upstream', 'openai:gpt-4o:-:-:text')).resolves.toMatchObject({
      state: 'priced', sku: 'openai:gpt-4o:-:-:text', rates: { input: 1, output: 2 },
    })
  })

  it('matches a case-variant model id when only one distinct id exists', async () => {
    const { service } = await setup({
      doc: documentWithModelIds(['MiniMax-M2.5']),
      registryModels: [{ sku: 'minimax:MiniMax-M2.5:-:-:text', modelId: 'minimax-m2.5' }],
    })
    await expect(service.sourceRates(scope, 'upstream', 'minimax:MiniMax-M2.5:-:-:text')).resolves.toMatchObject({
      state: 'priced', rates: { input: 1, output: 2 },
    })
  })

  it('reports ambiguous case variants as unpriced and names the candidates', async () => {
    const { service } = await setup({
      doc: documentWithModelIds(['Kimi-K3', 'kimi-k3']),
      registryModels: [{ sku: 'moonshotai/KIMI-K3:-:-:text', modelId: 'KIMI-K3' }],
    })
    await expect(service.sourceRates(scope, 'upstream', 'moonshotai/KIMI-K3:-:-:text')).resolves.toMatchObject({
      state: 'unpriced', currency: 'USD', candidates: ['Kimi-K3', 'kimi-k3'],
    })
  })

  it('acquires on demand and reports unavailable when no document was acquired', async () => {
    const acquired: string[] = []
    const { service } = await setup({ doc: undefined, ensure: async id => { acquired.push(id) } })
    await expect(service.sourceRates(scope, 'backup', 'alpha')).resolves.toMatchObject({ state: 'unavailable', currency: 'USD' })
    expect(acquired).toEqual(['backup'])
  })

  it('refuses an unknown source without reading a document', async () => {
    const { service } = await setup()
    await expect(service.sourceRates(scope, 'nope', 'alpha')).rejects.toThrow(/unknown price source/)
  })
})

describe('draft-only sync', () => {
  it('acquires the selected source on demand before reading its document', async () => {
    const acquired: string[] = []
    const { service } = await setup({
      doc: undefined,
      ensure: async sourceId => { acquired.push(sourceId) },
    })
    await expect(service.sync(scope, {}, 'admin@acme')).rejects.toThrow('has no document')
    expect(acquired).toEqual(['upstream'])
  })

  it('acquires a source when it is activated as the default', async () => {
    const acquired: string[] = []
    const { service } = await setup({
      ensure: async sourceId => { acquired.push(sourceId) },
    })
    await service.activate(scope, 'backup', 'admin@acme')
    expect(acquired).toEqual(['backup'])
  })

  it('keeps configured models the default source does not price', async () => {
    const { service } = await setup({
      registryModels: [...registry, { sku: 'gamma', modelId: 'gamma' }],
    })
    const result = await service.sync(scope, {}, 'admin@acme')
    expect(result.items.map(item => item.sku)).toEqual(['alpha', 'beta', 'gamma'])
    expect(result.items.find(item => item.sku === 'gamma')?.lists).toEqual({})
  })

  it('fills source-currency lists without touching billing beyond first-price adoption', async () => {
    const { store, service } = await setup()
    const result = await service.sync(scope, {}, 'admin@acme')
    expect(result.generation).toBe(0)
    expect(result.converted).toBe(0)
    expect(result.billingCurrency).toBe('CNY')
    // `alpha` had no billing list, so it adopted its first (USD) list.
    expect(result.firstPrice).toEqual(['alpha'])

    const draft = (await store.loadPriceCatalogDraft(scope))!
    expect(JSON.parse(draft.document).items).toHaveLength(2)
    const alpha = result.items.find(item => item.sku === 'alpha')!
    expect(alpha.lists.USD?.origin).toBe('website')
    // Four decimals, half-up, at conversion time.
    expect(alpha.lists.USD?.rates.input).toBe(1.2346)
    expect(alpha.billingCurrency).toBe('USD') // adopted from the registry model
    expect(alpha.lists.CNY).toBeUndefined()
  })

  it('materializes a frozen calculated list only when convert is requested', async () => {
    const { service } = await setup()
    const result = await service.sync(scope, { convert: true }, 'admin@acme')
    expect(result.converted).toBe(2)
    expect(result.rate).toBe(6.7)
    expect(result.asOf).toBe('2026-11-20')
    for (const item of result.items) {
      const calculated = item.lists.CNY!
      expect(calculated.origin).toBe('calculated')
      // The id names the source list's currency; the quote lives in calculatedFrom.
      expect(calculated.sourceId).toBe('upstream@USD')
      expect(calculated.calculatedFrom).toEqual({
        sourceId: 'upstream', currency: 'USD', rate: 6.7, asOf: '2026-11-20', digest: 'sha256:abc',
      })
      expect(item.billingCurrency).toBe('CNY')
      expect(item.lists.USD?.origin).toBe('website')
    }
    // The source list already rounded to 1.2346; 1.2346 × 6.7 = 8.27182.
    expect(result.items.find(item => item.sku === 'alpha')!.lists.CNY!.rates.input).toBe(8.2718)
    expect(result.items.find(item => item.sku === 'beta')!.lists.CNY!.rates.input).toBe(3.35)
  })

  it('refreshes a frozen calculated list on sync + convert, but keeps manual and pinned lists', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [{
      sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
      lists: {
        USD: {
          currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 99 },
        },
        CNY: {
          currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 1 },
          calculatedFrom: { sourceId: 'upstream', currency: 'USD', rate: 2, asOf: '2026-01-01' },
        },
      },
    }])
    const result = await service.sync(scope, { convert: true }, 'admin@acme')
    const alpha = result.items.find(item => item.sku === 'alpha')!
    // The pinned, manually authored source list survives a safe sync.
    expect(alpha.lists.USD?.origin).toBe('manual')
    expect(alpha.lists.USD?.rates.input).toBe(99)
    // A frozen derivation is the one protected list this gesture owns: it is
    // recomputed from the current document and quote rather than skipped.
    expect(alpha.lists.CNY?.origin).toBe('calculated')
    expect(alpha.lists.CNY?.sourceId).toBe('upstream@USD')
    // The derivation reads the current base list. The source list was pinned,
    // so that base is still the manual 99 — not the document's 1.2346.
    expect(alpha.lists.CNY?.rates.input).toBe(663.3)
    expect(alpha.lists.CNY?.calculatedFrom).toEqual({
      sourceId: 'console:admin', currency: 'USD', rate: 6.7, asOf: '2026-11-20',
    })
    expect(alpha.billingCurrency).toBe('CNY')
  })

  it('overwrites protected lists and converts in the same gesture', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [{
      sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
      lists: {
        USD: {
          currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 99 },
        },
        CNY: {
          currency: 'CNY', origin: 'registry', sourceId: 'registry', pinned: true, rates: { input: 7 },
        },
      },
    }])
    const result = await service.sync(scope, { convert: true, overwriteProtected: true }, 'admin@acme')
    const alpha = result.items.find(item => item.sku === 'alpha')!
    expect(alpha.lists.USD?.origin).toBe('website')
    expect(alpha.lists.USD?.rates.input).toBe(1.2346)
    expect(alpha.lists.CNY?.origin).toBe('calculated')
    expect(alpha.lists.CNY?.rates.input).toBe(8.2718)
    expect(alpha.billingCurrency).toBe('CNY')
  })

  it('skips protected lists by default but overwrites them on request', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [{
      sku: 'alpha',
      modelId: 'alpha',
      billingCurrency: 'USD',
      lists: {
        USD: {
          currency: 'USD',
          rates: { input: 9 },
          origin: 'manual',
          sourceId: 'console:admin',
          pinned: true,
        },
      },
    }])
    const safe = await service.sync(scope, {}, 'admin@acme')
    expect(safe.skippedPins).toBe(1)
    expect(safe.items.find(item => item.sku === 'alpha')!.lists.USD?.rates.input).toBe(9)

    const forced = await service.sync(scope, { overwriteProtected: true }, 'admin@acme')
    expect(forced.skippedPins).toBe(0)
    expect(forced.items.find(item => item.sku === 'alpha')!.lists.USD?.rates.input).toBe(1.2346)
  })

  it('does not add an empty row for a second SKU of an authored model with no lookup result', async () => {
    const { store, service } = await setup({
      registryModels: [...registry, { sku: 'alpha-alias', modelId: 'alpha' }],
    })
    await seedDraft(store, [{
      sku: 'alpha', modelId: 'alpha', billingCurrency: 'USD',
      lists: {
        USD: {
          currency: 'USD', rates: { input: 9 }, origin: 'manual',
          sourceId: 'console:admin', pinned: true,
        },
      },
    }])
    const result = await service.sync(scope, {}, 'admin@acme')
    const rows = result.items.filter(item => item.modelId === 'alpha')
    // The alias has no lookup result. One row for the model, with the
    // authored prices intact — never a second empty row that hides them.
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sku).toBe('alpha')
    expect(rows[0]!.lists.USD?.origin).toBe('manual')
    expect(rows[0]!.lists.USD?.rates.input).toBe(9)
    expect(result.skippedPins).toBe(1)
  })

  it('honours an sku scope and never publishes', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [{
      sku: 'beta', modelId: 'beta', billingCurrency: 'USD',
      lists: { USD: { currency: 'USD', rates: { input: 2 }, origin: 'manual', sourceId: 'console:admin' } },
    }])
    const result = await service.sync(scope, { skus: ['alpha'] }, 'admin@acme')
    expect(result.items.map(item => item.sku)).toEqual(['alpha', 'beta'])
    // beta was carried forward, not rewritten by this scoped sync.
    expect(result.items.find(item => item.sku === 'beta')!.lists.USD?.rates.input).toBe(2)
    expect(result.generation).toBe(4)
  })

  it('refuses to sync while a publish is in flight', async () => {
    const { service } = await setup({ publishing: () => true })
    await expect(service.sync(scope, {}, 'admin@acme')).rejects.toBeInstanceOf(PublishInProgressError)
    await expect(service.activate(scope, 'seed', 'admin@acme')).rejects.toBeInstanceOf(PublishInProgressError)
  })

  it('refuses conversion with no usable rate', async () => {
    const { service } = await setup({ exchange: undefined })
    await expect(service.sync(scope, { convert: true }, 'admin@acme')).rejects.toThrow(/no USD\/CNY rate/)
  })
})

/** The console's mapped shape: one manual USD list with rates it just edited. */
function editableItem(overrides: Partial<PriceCatalogItem> = {}): PriceCatalogItem {
  return {
    sku: 'alpha',
    modelId: 'alpha',
    billingCurrency: 'USD',
    lists: {
      USD: {
        currency: 'USD',
        origin: 'manual',
        sourceId: 'console:editor',
        rates: { input: 7.5, output: 15 },
      },
    },
    ...overrides,
  }
}

describe('draft save', () => {
  it('keeps the generation and provenance while replacing only the items', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [])
    expect(await service.saveDraft(scope, { items: [editableItem()] }, 'editor@acme')).toEqual({
      generation: 4, count: 1,
    })
    const draft = (await store.loadPriceCatalogDraft(scope))!
    expect(draft.generation).toBe(4)
    expect(JSON.parse(draft.document)).toMatchObject({
      source: 'seed',
      generation: 4,
      author: 'editor@acme',
      items: [{ sku: 'alpha', lists: { USD: { rates: { input: 7.5, output: 15 } } } }],
    })
    // A save is authoring only: no active row is created or rewritten.
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
  })

  it('defaults the provenance of a first draft from settings', async () => {
    const { store, service } = await setup()
    expect(await service.saveDraft(scope, { items: [editableItem()] }, 'editor@acme')).toEqual({
      generation: 0, count: 1,
    })
    expect(JSON.parse((await store.loadPriceCatalogDraft(scope))!.document)).toMatchObject({
      source: 'upstream',
      currency: 'CNY',
      baseCurrency: 'USD',
      exchange: 6.7,
      generation: 0,
    })
  })

  it('refuses invalid items and leaves the draft byte-for-byte unchanged', async () => {
    const { store, service } = await setup()
    await seedDraft(store, [])
    const before = (await store.loadPriceCatalogDraft(scope))!.document
    const bad: readonly { readonly items: unknown; readonly message: RegExp }[] = [
      { items: [editableItem(), editableItem()], message: /duplicate catalog sku/ },
      {
        items: [editableItem({
          lists: { USD: { currency: 'USD', origin: 'manual', sourceId: 'console:editor', rates: { input: -1 } } },
        })],
        message: /non-negative/,
      },
      {
        items: [editableItem({
          lists: { USD: { currency: 'USD', origin: 'oracle', sourceId: 'console:editor', rates: {} } },
        })],
        message: /origin must be one of/,
      },
      { items: [editableItem({ billingCurrency: 'EUR' as PriceCatalogItem['billingCurrency'] })], message: /billingCurrency must be one of/ },
      {
        items: [editableItem({
          lists: {
            CNY: {
              currency: 'CNY', origin: 'calculated', sourceId: 'console:editor', rates: {},
              calculatedFrom: { sourceId: 'seed', currency: 'USD', rate: 6.7, asOf: 42 as unknown as string },
            },
          },
        })],
        message: /calculatedFrom needs an asOf/,
      },
    ]
    for (const { items, message } of bad) {
      await expect(service.saveDraft(scope, { items: items as readonly PriceCatalogItem[] }, 'editor@acme'))
        .rejects.toThrow(message)
      expect((await store.loadPriceCatalogDraft(scope))!.document).toBe(before)
    }
  })

  it('publishes the saved numbers only at the separate publish call', async () => {
    const { store, service } = await setup()
    await service.saveDraft(scope, { items: [editableItem()] }, 'editor@acme')
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
    expect((await service.catalogStatus(scope)).activeGeneration).toBe(0)

    expect((await service.publish(scope, 'bob@acme')).activeGeneration).toBe(1)
    const active = (await store.loadPriceCatalogActive(scope))!
    expect(JSON.parse(active.document).items).toMatchObject([{
      sku: 'alpha',
      lists: { USD: { rates: { input: 7.5, output: 15 } } },
    }])
  })

  it('refuses a save while a publish is in flight', async () => {
    const { service } = await setup({ publishing: () => true })
    await expect(service.saveDraft(scope, { items: [editableItem()] }, 'editor@acme'))
      .rejects.toBeInstanceOf(PublishInProgressError)
  })
})

const signer = createHmacSigner('pricing-catalog-test')
const policyDocument = {
  roles: [
    { name: 'admin', actions: ['*'], resources: ['*'] },
    { name: 'billing_viewer', actions: ['price:read'], resources: ['*'] },
  ],
  grants: [
    { principalId: 'admin@acme', role: 'admin', scope: 'acme' },
    { principalId: 'viewer@acme', role: 'billing_viewer', scope: 'acme' },
  ],
  denies: [],
  abac: [],
}

async function apiOf(service: PricingCatalogService, sharedStore?: ControlPlaneStore) {
  const database = sharedStore?.db ?? new SqliteDatabase(':memory:')
  if (sharedStore === undefined) await ControlPlaneStore.migrate(database)
  const policyBundle = compilePolicyBundle(1, policyDocument, signer)
  const policy = await PolicyEvaluator.create(policyBundle, { signer })
  const sessions = new MemorySessionStore()
  const api = new ControlPlaneApi({
    store: sharedStore ?? new ControlPlaneStore(database),
    audit: new SqliteAdminAudit(database),
    policy,
    pricing: service,
    authenticate: async headers => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  return { api, sessions }
}

async function token(sessions: MemorySessionStore, principalId: string) {
  return (await sessions.create({ principalId, principalType: 'user', orgId: 'acme', roles: [] })).token
}

describe('pricing routes', () => {
  it('serves the settings and sources shapes under the admin mount', async () => {
    const { service } = await setup()
    const { api, sessions } = await apiOf(service)
    const t = await token(sessions, 'admin@acme')
    const headers = { authorization: `Bearer ${t}` }
    const settings = await api.handle({ method: 'GET', path: '/admin/pricing/settings', headers })
    expect(settings.status).toBe(200)
    expect(settings.body).toMatchObject({ currency: 'CNY', source: 'config' })
    const sources = await api.handle({ method: 'GET', path: '/admin/price-sources', headers })
    expect(sources.status).toBe(200)
    expect((sources.body as { sources: readonly unknown[] }).sources).toHaveLength(3)
  })

  it('serves a named source rates read and validates its query', async () => {
    const { service } = await setup()
    const { api, sessions } = await apiOf(service)
    const headers = { authorization: `Bearer ${await token(sessions, 'admin@acme')}` }
    const path = '/admin/price-catalog/source-rates'
    const query = { source: 'upstream', sku: 'alpha' }
    const rates = await api.handle({ method: 'GET', path, query, headers })
    expect(rates.status).toBe(200)
    expect(rates.body).toMatchObject({ sourceId: 'upstream', sku: 'alpha', currency: 'USD', state: 'priced' })
    const denied = await api.handle({
      method: 'GET', path, query, headers: { authorization: `Bearer ${await token(sessions, 'nobody@acme')}` },
    })
    expect(denied.status).toBe(403)
    const invalid = await api.handle({ method: 'GET', path, query: { sku: 'alpha' }, headers })
    expect(invalid.status).toBe(400)
  })

  it('answers 403 without registry:write and 409 during a publish', async () => {
    const { service } = await setup({ publishing: () => true })
    const { api, sessions } = await apiOf(service)
    const viewer = await token(sessions, 'viewer@acme')
    const denied = await api.handle({
      method: 'POST',
      path: '/admin/pricing/source',
      headers: { authorization: `Bearer ${viewer}` },
      body: { sourceId: 'upstream' },
    })
    expect(denied.status).toBe(403)

    const admin = await token(sessions, 'admin@acme')
    const conflict = await api.handle({
      method: 'POST',
      path: '/admin/price-catalog/sync',
      headers: { authorization: `Bearer ${admin}` },
      body: {},
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ error: { code: 'publish_in_progress' } })
  })
})

describe('price catalog draft route', () => {
  const path = '/admin/price-catalog/draft'
  const body = { items: [editableItem()] }

  it('audits the write as registry:write and never publishes', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const { api, sessions } = await apiOf(serviceOf(store), store)
    const admin = await token(sessions, 'admin@acme')
    const viewer = await token(sessions, 'viewer@acme')

    const denied = await api.handle({
      method: 'PUT', path, headers: { authorization: `Bearer ${viewer}` }, body,
    })
    expect(denied.status).toBe(403)

    const saved = await api.handle({
      method: 'PUT', path, headers: { authorization: `Bearer ${admin}` }, body,
    })
    expect(saved.status).toBe(200)
    expect(saved.body).toEqual({ generation: 0, count: 1 })
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()

    const audit = await database.all<{ action: string }>('SELECT action FROM admin_audit WHERE org_id = ?', ['acme'])
    expect(audit.some(row => row.action === 'registry:write:price')).toBe(true)
  })

  it('answers 409 during a publish and 501 with no pricing backend', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const policyBundle = compilePolicyBundle(1, policyDocument, signer)
    const policy = await PolicyEvaluator.create(policyBundle, { signer })
    const sessions = new MemorySessionStore()

    const busy = await apiOf(serviceOf(store, { publishing: () => true }), store)
    const admin = await token(busy.sessions, 'admin@acme')
    const conflict = await busy.api.handle({
      method: 'PUT', path, headers: { authorization: `Bearer ${admin}` }, body,
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ error: { code: 'publish_in_progress' } })

    const unconfigured = new ControlPlaneApi({
      store,
      audit: new SqliteAdminAudit(database),
      policy,
      authenticate: async headers => {
        const raw = headers.authorization
        const credential = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
        return credential === undefined ? undefined : sessions.resolve(credential)
      },
    })
    const unconfiguredAdmin = await token(sessions, 'admin@acme')
    const missing = await unconfigured.handle({
      method: 'PUT', path, headers: { authorization: `Bearer ${unconfiguredAdmin}` }, body,
    })
    expect(missing.status).toBe(501)
    expect(missing.body).toMatchObject({ error: { code: 'not_configured' } })
  })
})

describe('price catalog sync route', () => {
  const path = '/admin/price-catalog/sync'

  /** The live matrix case: a CNY manual billing list, no USD list yet. */
  async function manualBillingDraft(store: ControlPlaneStore) {
    await seedDraft(store, [{
      sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
      lists: {
        CNY: { currency: 'CNY', origin: 'manual', sourceId: 'console:admin', rates: { input: 5, output: 10 } },
      },
    }])
  }

  async function routeOf(store: ControlPlaneStore, service = serviceOf(store)) {
    const { api, sessions } = await apiOf(service, store)
    const headers = { authorization: `Bearer ${await token(sessions, 'admin@acme')}` }
    return { api, sessions, headers }
  }

  /** The sync body the route hands to the service, as the console sees it. */
  function itemsOf(body: unknown): readonly PriceCatalogItem[] {
    return (body as { items: readonly PriceCatalogItem[] }).items
  }

  it('Sync all adds the source-currency list through the route without rewriting a manual billing list', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    await manualBillingDraft(store)
    // A CNY-billing model with no CNY list adopts its first (USD) list, so the
    // route can report a first price separately from the protected list.
    const service = serviceOf(store, {
      registryModels: [
        { sku: 'alpha', modelId: 'alpha' },
        { sku: 'beta', modelId: 'beta', billingCurrency: 'CNY' },
      ],
    })
    const { api, headers } = await routeOf(store, service)
    const response = await api.handle({ method: 'POST', path, headers, body: {} })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({
      authoringCurrency: 'USD', billingCurrency: 'CNY',
      kept: 2, converted: 0, skippedPins: 0, firstPrice: ['beta'],
    })
    const alpha = itemsOf(response.body).find(item => item.sku === 'alpha')!
    // The protected CNY list keeps both its numbers and its origin; the row is
    // drafted because the USD source-currency list was added alongside it.
    expect(alpha.lists.CNY).toMatchObject({ origin: 'manual', sourceId: 'console:admin', rates: { input: 5, output: 10 } })
    expect(alpha.lists.USD).toMatchObject({ origin: 'website', sourceId: 'upstream', rates: { input: 1.2346, output: 2.4691 } })
    expect(alpha.billingCurrency).toBe('CNY')
    // A sync writes the draft only; the catalog the console reloads is still
    // the active generation, with no authored items.
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
    const read = await api.handle({ method: 'GET', path: '/admin/price-catalog', headers })
    expect(read.status).toBe(200)
    expect((read.body as { items?: unknown }).items).toBeUndefined()
    const audit = await database.all<{ action: string }>('SELECT action FROM admin_audit WHERE org_id = ?', ['acme'])
    expect(audit.some(row => row.action === 'registry:write:price')).toBe(true)
  })

  it('Sync + convert refreshes a calculated target but skips manual, pinned and registry lists', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    await seedDraft(store, [
      {
        sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
        lists: {
          USD: { currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 99 } },
          CNY: { currency: 'CNY', origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 1 } },
        },
      },
      {
        sku: 'beta', modelId: 'beta', billingCurrency: 'CNY',
        lists: {
          USD: { currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 7 } },
          CNY: { currency: 'CNY', origin: 'registry', sourceId: 'registry', pinned: true, rates: { input: 2 } },
        },
      },
    ])
    const { api, headers } = await routeOf(store)
    const response = await api.handle({ method: 'POST', path, headers, body: { convert: true } })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ converted: 1, skippedPins: 3, rate: 6.7 })
    const alpha = itemsOf(response.body).find(item => item.sku === 'alpha')!
    const beta = itemsOf(response.body).find(item => item.sku === 'beta')!
    expect(alpha.lists.USD?.rates.input).toBe(99)
    expect(alpha.lists.CNY).toMatchObject({
      origin: 'calculated', sourceId: 'upstream@USD', rates: { input: 663.3 },
      calculatedFrom: { sourceId: 'console:admin', currency: 'USD', rate: 6.7, asOf: '2026-11-20' },
    })
    expect(beta.lists.USD?.rates.input).toBe(7)
    expect(beta.lists.CNY).toMatchObject({ origin: 'registry', rates: { input: 2 } })
  })

  it('Overwrite protected converts and replaces manual and registry lists in one route call', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    await seedDraft(store, [
      {
        sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
        lists: {
          USD: { currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 99 } },
          CNY: { currency: 'CNY', origin: 'registry', sourceId: 'registry', pinned: true, rates: { input: 7 } },
        },
      },
      {
        sku: 'beta', modelId: 'beta', billingCurrency: 'CNY',
        lists: {
          USD: { currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 8 } },
          CNY: { currency: 'CNY', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 9 } },
        },
      },
    ])
    const { api, headers } = await routeOf(store)
    const response = await api.handle({
      method: 'POST', path, headers, body: { convert: true, overwriteProtected: true },
    })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ converted: 2, skippedPins: 0 })
    const alpha = itemsOf(response.body).find(item => item.sku === 'alpha')!
    const beta = itemsOf(response.body).find(item => item.sku === 'beta')!
    expect(alpha.lists.USD).toMatchObject({ origin: 'website', rates: { input: 1.2346 } })
    expect(alpha.lists.CNY).toMatchObject({ origin: 'calculated', rates: { input: 8.2718 } })
    expect(beta.lists.USD).toMatchObject({ origin: 'website', rates: { input: 0.5 } })
    expect(beta.lists.CNY).toMatchObject({ origin: 'calculated', rates: { input: 3.35 } })
    expect([alpha.billingCurrency, beta.billingCurrency]).toEqual(['CNY', 'CNY'])
  })

  it('accepts the query-string convert flag and drops non-string sku filters', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const { api, headers } = await routeOf(store)
    // The query flag is honoured even when a body flag says otherwise; `42` is
    // not a sku and must not widen the scope.
    const response = await api.handle({
      method: 'POST', path, headers, query: { convert: '1' },
      body: { convert: false, skus: ['alpha', 42] },
    })
    expect(response.status).toBe(200)
    expect(response.body).toMatchObject({ converted: 1 })
    expect(itemsOf(response.body).map(item => item.sku)).toEqual(['alpha', 'beta'])
    const alpha = itemsOf(response.body).find(item => item.sku === 'alpha')!
    expect(alpha.lists.CNY?.origin).toBe('calculated')
    expect(itemsOf(response.body).find(item => item.sku === 'beta')!.lists).toEqual({})
  })

  it('keeps an authored row when a second SKU of the same model has no lookup result', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const service = serviceOf(store, {
      registryModels: [...registry, { sku: 'alpha-alias', modelId: 'alpha' }],
    })
    await seedDraft(store, [{
      sku: 'alpha', modelId: 'alpha', billingCurrency: 'USD',
      lists: { USD: { currency: 'USD', origin: 'manual', sourceId: 'console:admin', pinned: true, rates: { input: 9 } } },
    }])
    const { api, headers } = await routeOf(store, service)
    const response = await api.handle({ method: 'POST', path, headers, body: {} })
    expect(response.status).toBe(200)
    expect(itemsOf(response.body).map(item => item.sku)).toEqual(['alpha', 'beta'])
    expect(itemsOf(response.body).find(item => item.sku === 'alpha')).toMatchObject({
      lists: { USD: { origin: 'manual', rates: { input: 9 } } },
    })
    expect(response.body).toMatchObject({ skippedPins: 1 })
  })

  it('answers 403 without registry:write, 409 during a publish and 501 with no pricing backend', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const policyBundle = compilePolicyBundle(1, policyDocument, signer)
    const policy = await PolicyEvaluator.create(policyBundle, { signer })
    const sessions = new MemorySessionStore()

    const { api, sessions: routeSessions } = await routeOf(store, serviceOf(store, { publishing: () => true }))
    const viewer = await token(routeSessions, 'viewer@acme')
    const denied = await api.handle({
      method: 'POST', path, headers: { authorization: `Bearer ${viewer}` }, body: {},
    })
    expect(denied.status).toBe(403)
    const admin = await token(routeSessions, 'admin@acme')
    const conflict = await api.handle({
      method: 'POST', path, headers: { authorization: `Bearer ${admin}` }, body: {},
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ error: { code: 'publish_in_progress' } })

    const unconfigured = new ControlPlaneApi({
      store,
      audit: new SqliteAdminAudit(database),
      policy,
      authenticate: async headers => {
        const raw = headers.authorization
        const credential = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
        return credential === undefined ? undefined : sessions.resolve(credential)
      },
    })
    const unconfiguredAdmin = await token(sessions, 'admin@acme')
    const missing = await unconfigured.handle({
      method: 'POST', path, headers: { authorization: `Bearer ${unconfiguredAdmin}` }, body: {},
    })
    expect(missing.status).toBe(501)
    expect(missing.body).toMatchObject({ error: { code: 'not_configured' } })
  })
})

describe('authored catalog publication', () => {
  /** A draft with two authored items, written by alice. */
  async function draft(store: ControlPlaneStore, generation = 0): Promise<void> {
    const items: readonly PriceCatalogItem[] = [{
      sku: 'alpha',
      modelId: 'alpha',
      billingCurrency: 'USD',
      lists: {
        USD: {
          currency: 'USD',
          origin: 'website',
          sourceId: 'upstream',
          rates: { input: 1, output: 2 },
        },
      },
    }]
    await store.savePriceCatalogDraft(scope, { source: 'upstream', generation, items }, generation, 'alice@acme')
  }

  it('keeps one draft and one active row, bumps the generation and carries provenance', async () => {
    const { store, service } = await setup()
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
    await draft(store)

    const first = await service.publish(scope, 'bob@acme')
    expect(first).toMatchObject({
      activeGeneration: 1,
      loadedGeneration: 1,
      source: 'upstream',
      publishedAt: NOW.toISOString(),
      publishedBy: 'bob@acme',
    })
    const active = (await store.loadPriceCatalogActive(scope))!
    expect(active.kind).toBe('active')
    expect(active.generation).toBe(1)
    expect(active.publishedBy).toBe('bob@acme')
    // The draft survives a successful publish and its generation advances, so
    // a later publish is monotonic instead of reusing generation 1.
    const after = (await store.loadPriceCatalogDraft(scope))!
    expect(after.kind).toBe('draft')
    expect(after.generation).toBe(1)
    expect(JSON.parse(after.document)).toMatchObject({ source: 'upstream' })

    const second = await service.publish(scope, 'carol@acme')
    expect(second.activeGeneration).toBe(2)
    expect(second.publishedBy).toBe('carol@acme')
  })

  it('compiles the published rates into a hashable bundle section', async () => {
    const { store, service } = await setup()
    await draft(store)
    await service.publish(scope, 'bob@acme')

    // The composition root feeds loadCatalog straight into the bundle compiler,
    // which canonicalizes the section document. A card without `validFrom`
    // made every restart after a publish die with a CanonicalJsonError.
    const snapshot = await store.loadCatalog(scope)
    expect(snapshot).toMatchObject({
      rateCard: { version: '1', validFrom: NOW.toISOString(), skus: { alpha: { input: 1, output: 2 } } },
    })
    const section = compilePriceCatalogSection(snapshot as Parameters<typeof compilePriceCatalogSection>[0])
    expect(section.status).toBe('present')
    expect(section.document).toMatchObject({ validFrom: NOW.toISOString() })
  })

  it('refuses an empty publish without writing an active row', async () => {
    const { store, service } = await setup()
    await expect(service.publish(scope, 'bob@acme')).rejects.toThrow(/no price catalog draft to publish/)
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
  })

  it('refuses while a publish is in flight, leaving the draft untouched', async () => {
    let inFlight = false
    const { store, service } = await setup({ publishing: () => inFlight })
    await draft(store)
    inFlight = true
    await expect(service.publish(scope, 'bob@acme')).rejects.toBeInstanceOf(PublishInProgressError)
    inFlight = false
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
    expect(JSON.parse((await store.loadPriceCatalogDraft(scope))!.document)).toMatchObject({ source: 'upstream' })
  })

  it('publishes through the admin route with write permission and audit', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    await draft(store)
    const { api, sessions } = await apiOf(serviceOf(store), store)
    const admin = await token(sessions, 'admin@acme')
    const viewer = await token(sessions, 'viewer@acme')
    const headers = { authorization: `Bearer ${admin}` }

    const denied = await api.handle({
      method: 'POST', path: '/admin/price-catalog/publish',
      headers: { authorization: `Bearer ${viewer}` }, body: {},
    })
    expect(denied.status).toBe(403)

    const published = await api.handle({
      method: 'POST', path: '/admin/price-catalog/publish', headers, body: {},
    })
    expect(published.status).toBe(200)
    expect(published.body).toMatchObject({ activeGeneration: 1, publishedBy: 'admin@acme' })
    expect(await store.loadPriceCatalogActive(scope)).toMatchObject({ generation: 1 })

    const read = await api.handle({ method: 'GET', path: '/admin/price-catalog', headers })
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({
      activeGeneration: 1, loadedGeneration: 1,
      items: [{
        sku: 'alpha', modelId: 'alpha', billingCurrency: 'USD',
        lists: { USD: { currency: 'USD', origin: 'website', sourceId: 'upstream', rates: { input: 1, output: 2 } } },
      }],
    })

    const audit = await database.all<{ action: string }>('SELECT action FROM admin_audit WHERE org_id = ?', ['acme'])
    expect(audit.some(row => row.action === 'registry:write:price')).toBe(true)
  })

  it('reads back the source type and id the console saved, after publish', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    const { api, sessions } = await apiOf(serviceOf(store), store)
    const headers = { authorization: `Bearer ${await token(sessions, 'admin@acme')}` }
    const saved = await api.handle({
      method: 'PUT', path: '/admin/price-catalog/draft', headers,
      body: { items: [{
        sku: 'alpha', modelId: 'alpha', billingCurrency: 'CNY',
        lists: {
          CNY: { currency: 'CNY', origin: 'file', sourceId: 'contract-2026', rates: { input: 16.75 } },
          USD: {
            currency: 'USD', origin: 'calculated', sourceId: 'contract-2026@CNY', rates: { input: 2.5 },
            calculatedFrom: {
              sourceId: 'contract-2026@CNY', currency: 'CNY', rate: 6.7,
              asOf: '2026-11-27T00:00:00.000Z',
            },
          },
        },
      }] },
    })
    expect(saved.status).toBe(200)
    const published = await api.handle({ method: 'POST', path: '/admin/price-catalog/publish', headers, body: {} })
    expect(published.status).toBe(200)

    const read = await api.handle({ method: 'GET', path: '/admin/price-catalog', headers })
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({
      items: [{
        billingCurrency: 'CNY',
        lists: {
          CNY: { origin: 'file', sourceId: 'contract-2026' },
          USD: {
            origin: 'calculated', sourceId: 'contract-2026@CNY',
            calculatedFrom: { currency: 'CNY', rate: 6.7 },
          },
        },
      }],
    })
  })

  it('answers 409 when a publish is already in flight', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database, { now: () => NOW })
    await draft(store)
    const { api, sessions } = await apiOf(serviceOf(store, { publishing: () => true }), store)
    const admin = await token(sessions, 'admin@acme')
    const conflict = await api.handle({
      method: 'POST', path: '/admin/price-catalog/publish',
      headers: { authorization: `Bearer ${admin}` }, body: {},
    })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ error: { code: 'publish_in_progress' } })
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
  })
})

describe('price_catalog active/draft migration', () => {
  it('splits a legacy single row into the draft and is idempotent', async () => {
    const database = new SqliteDatabase(':memory:')
    await ControlPlaneStore.migrate(database)
    // Recreate the pre-split shape: one row per org, no `kind`, no provenance.
    await database.exec('DROP TABLE price_catalog')
    await database.exec(
      'CREATE TABLE price_catalog ('
      + 'org_id TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 0, '
      + 'document TEXT NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, '
      + 'PRIMARY KEY (org_id))',
    )
    await database.run(
      'INSERT INTO price_catalog (org_id, generation, document, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)',
      ['acme', 3, JSON.stringify({ source: 'upstream' }), NOW.toISOString(), 'alice@acme'],
    )

    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    const draft = await store.loadPriceCatalogDraft(scope)
    expect(draft).toMatchObject({ kind: 'draft', generation: 3, updatedBy: 'alice@acme' })
    expect(JSON.parse(draft!.document)).toMatchObject({ source: 'upstream' })
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()

    // A second migration sees `kind` and is a no-op: no active row appears.
    await ControlPlaneStore.migrate(database)
    expect(await store.loadPriceCatalogActive(scope)).toBeUndefined()
    expect((await store.loadPriceCatalogDraft(scope))!.generation).toBe(3)
  })
})
