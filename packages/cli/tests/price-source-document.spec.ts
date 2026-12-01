// SPDX-License-Identifier: Apache-2.0
/**
 * The price-source document the admin sync reads.
 *
 * The composition root owns the acquired bytes. These tests pin that the
 * reader reports the selected source's document with its declared currency and
 * provenance, that an unacquired or inactive source has no document, and that
 * a transport ETag is never presented as a body digest.
 */

import { describe, expect, it } from 'vitest'
import {
  CatalogPriceSource,
  digestOfBytes,
  loadPriceCatalog,
} from '@aifudogs/gateway-accounting'
import type { CatalogSnapshot, PriceCatalogCache } from '@aifudogs/gateway-accounting'
import { logPriceSourceStatus, priceCatalogInputFromBundleSection, priceSourceDocumentReaderOf } from '../src/serve.ts'

const FETCHED_AT = '2026-11-28T06:00:00.000Z'
const WEBSITE = 'https://example.invalid/data.json'
const DATA = [{
  id: 'test-provider',
  models: [{
    id: 'test-model',
    prices: {
      input_mtok: 1,
      output_mtok: 2,
      cache_write_mtok: 1.25,
      cache_write_1h_mtok: 2,
    },
  }],
}]
const BODY = JSON.stringify(DATA)
const DIGEST = digestOfBytes(BODY)

/** The bytes are already acquired: the reader must not fetch or write. */
function cacheOf(snapshot?: CatalogSnapshot): PriceCatalogCache {
  return {
    read: async () => snapshot,
    write: async () => { throw new Error('the document reader must not acquire bytes') },
  }
}

function noFetch(): never {
  throw new Error('the document reader must not fetch')
}

describe('priceSourceDocumentReaderOf', () => {
  it('reads the selected source with its declared currency and provenance', async () => {
    const source = new CatalogPriceSource({
      id: 'feed',
      kind: 'website',
      selected: true,
      website: WEBSITE,
      currency: 'CNY',
      cache: cacheOf({
        source: 'genai-prices',
        url: WEBSITE,
        digest: DIGEST,
        revision: '"v7"',
        fetchedAt: FETCHED_AT,
        data: DATA,
      }),
      fetch: noFetch,
    })
    const catalog = await source.start()
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'feed',
      currency: 'CNY',
      sources: new Map([['feed', source]]),
      catalog: () => source.current(),
    })

    const document = await reader.read('feed')
    expect(document).toBeDefined()
    expect(document?.sourceId).toBe('feed')
    expect(document?.currency).toBe('CNY')
    expect(document?.catalog).toBe(catalog)
    expect(document?.version).toBe(source.status().version)
    expect(document?.fetchedAt).toBe(FETCHED_AT)
    // The ETag stays a transport revision: it is visible on the source's
    // status but never folded into the digest of the document.
    expect(source.status().revision).toBe('"v7"')
    expect(document?.digest).toBe(DIGEST)
    expect(document?.digest).not.toContain('v7')
  })

  it('has no document until the bytes are acquired, including for a non-default source', async () => {
    const unacquired = new CatalogPriceSource({
      id: 'feed',
      kind: 'website',
      selected: true,
      website: WEBSITE,
      cache: cacheOf(),
      fetch: noFetch,
    })
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'feed',
      currency: 'USD',
      sources: new Map([['feed', unacquired]]),
      catalog: () => unacquired.current(),
    })
    expect(unacquired.status().delivery).toBe('none')
    expect(await reader.read('feed')).toBeUndefined()
    expect(await reader.read('backup')).toBeUndefined()

    // A website declared beside the default is still acquired at startup for
    // counts and last update; selection alone decides what bills.
    const backup = new CatalogPriceSource({
      id: 'backup',
      kind: 'website',
      selected: false,
      acquire: true,
      website: 'https://example.invalid/backup.json',
      cache: cacheOf({
        source: 'genai-prices',
        digest: DIGEST,
        fetchedAt: FETCHED_AT,
        data: DATA,
      }),
      fetch: noFetch,
    })
    const backupCatalog = await backup.start()
    const backupReader = priceSourceDocumentReaderOf({
      sourceId: 'feed',
      sources: new Map([['feed', unacquired], ['backup', backup]]),
      catalog: () => unacquired.current(),
    })
    expect(backup.status().selected).toBe(false)
    expect((await backupReader.read('backup'))?.catalog).toBe(backupCatalog)
    expect((await backupReader.read('backup'))?.fetchedAt).toBe(FETCHED_AT)
  })

  it('reads the installed bundle catalog without a second acquisition', async () => {
    const bundleCatalog = await loadPriceCatalog(DATA)
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'default',
      currency: 'CNY',
      catalog: () => bundleCatalog,
    })

    const document = await reader.read('default')
    expect(document).toMatchObject({ sourceId: 'default', currency: 'CNY' })
    expect(document?.catalog).toBe(bundleCatalog)
    expect(document?.digest).toBeUndefined()
    expect(await reader.read('seed')).toBeUndefined()
  })

  it('acquires a just-selected source on demand, once, so a sync can read it', async () => {
    let fetches = 0
    let bytes = BODY
    const source = new CatalogPriceSource({
      id: 'selected-later',
      kind: 'website',
      selected: false,
      acquire: true,
      website: WEBSITE,
      currency: 'USD',
      fetch: async () => {
        fetches += 1
        return { text: async () => bytes, headers: new Headers(), ok: true, status: 200 }
      },
    })
    // Built while `local-dev` is the default: the newly selected website was
    // never acquired at startup. `ensure` must fetch it before `read`.
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'local-dev',
      sources: new Map([['selected-later', source]]),
      catalog: () => undefined,
    })
    expect(await reader.read('selected-later')).toBeUndefined()
    await reader.ensure?.('selected-later')
    expect(fetches).toBe(1)
    const document = await reader.read('selected-later')
    expect(document?.catalog).toBeDefined()
    expect(document?.currency).toBe('USD')
    // A second sync must not trigger another network fetch.
    await reader.ensure?.('selected-later')
    expect(fetches).toBe(1)
    // An already-acquired source is never re-acquired by `ensure`.
    expect(bytes).toBe(BODY)
  })

  it('reports the on-demand acquisition through the logging hook', async () => {
    let acquired = ''
    const source = new CatalogPriceSource({
      id: 'selected-later',
      kind: 'website',
      selected: false,
      acquire: true,
      website: WEBSITE,
      currency: 'USD',
      fetch: async () => ({ text: async () => BODY, headers: new Headers(), ok: true, status: 200 }),
    })
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'local-dev',
      sources: new Map([['selected-later', source]]),
      catalog: () => undefined,
      onAcquired: id => { acquired = id },
    })
    expect(acquired).toBe('')
    await reader.ensure?.('selected-later')
    expect(acquired).toBe('selected-later')
    // An already-acquired source must not log a second acquisition.
    acquired = ''
    await reader.ensure?.('selected-later')
    expect(acquired).toBe('')
  })

  it('reports a declared source\'s own catalog even when it is the config default', async () => {
    const source = new CatalogPriceSource({
      id: 'feed',
      kind: 'website',
      selected: true,
      website: WEBSITE,
      currency: 'CNY',
      cache: cacheOf({
        source: 'genai-prices',
        digest: DIGEST,
        fetchedAt: FETCHED_AT,
        data: DATA,
      }),
      fetch: noFetch,
    })
    const own = await source.start()
    // The runtime selection may have moved to another source; the authority is
    // never reported as this source's document.
    const authority = await loadPriceCatalog([{
      id: 'other',
      models: [{ id: 'other-model', prices: { input_mtok: 9, output_mtok: 9 } }],
    }])
    const reader = priceSourceDocumentReaderOf({
      sourceId: 'feed',
      currency: 'CNY',
      sources: new Map([['feed', source]]),
      catalog: () => authority,
    })
    const document = await reader.read('feed')
    expect(document?.catalog).toBe(own)
    expect(document?.catalog).not.toBe(authority)
    expect(document?.currency).toBe('CNY')
  })

  it('parses published authored rates and legacy accounting rates into a real catalog', async () => {
    const section = {
      source: 'genai-prices',
      version: '4',
      validFrom: '2026-11-28T09:21:12.061Z',
      skus: {
        'omlx:gemma-4-e4b-it-4bit:-:-:text': { input: 100, output: 100, cacheRead: 10, cacheWrite: 125 },
        'volc-ark:deepseek-v4-flash-ga-260731:-:-:text': { input: 10, output: 10 },
        'minimax:MiniMax-M2.7:-:-:text': {
          inputPer1M: 0.3,
          outputPer1M: 1.2,
          tiers: [{ fromInputTokens: 1_000, inputPer1M: 0.4, outputPer1M: 1.3 }],
        },
      },
    }
    const catalog = await loadPriceCatalog(priceCatalogInputFromBundleSection(section))
    expect(catalog.models).toHaveLength(3)
    const gemma = catalog.find('omlx:gemma-4-e4b-it-4bit:-:-:text')
    expect(gemma?.cards.at(-1)?.skus['omlx:gemma-4-e4b-it-4bit:-:-:text']).toMatchObject({
      inputPer1M: 100, outputPer1M: 100, cacheReadPer1M: 10, cacheWritePer1M: 125,
    })
    const deepseek = catalog.find('volc-ark:deepseek-v4-flash-ga-260731:-:-:text')
    expect(deepseek?.cards.at(-1)?.skus['volc-ark:deepseek-v4-flash-ga-260731:-:-:text']).toMatchObject({
      inputPer1M: 10, outputPer1M: 10,
    })
    const minimax = catalog.find('minimax:MiniMax-M2.7:-:-:text')
    expect(minimax?.cards.at(-1)?.skus['minimax:MiniMax-M2.7:-:-:text']?.tiers?.[0]).toMatchObject({
      fromInputTokens: 1_000, inputPer1M: 0.4, outputPer1M: 1.3,
    })
  })

  it('writes one structured loader-status line with real model and price counts', async () => {
    const source = new CatalogPriceSource({
      id: 'feed',
      kind: 'website',
      selected: true,
      website: WEBSITE,
      currency: 'USD',
      cache: cacheOf({
        source: 'genai-prices',
        url: WEBSITE,
        digest: DIGEST,
        fetchedAt: FETCHED_AT,
        data: DATA,
      }),
      fetch: noFetch,
    })
    await source.start()
    const lines: string[] = []
    const original = console.log
    console.log = (line: string) => { lines.push(line) }
    try {
      logPriceSourceStatus(source, 'acquired')
    } finally {
      console.log = original
    }
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({
      type: 'catalog',
      event: 'acquired',
      source: 'feed',
      kind: 'website',
      delivery: 'cache',
      state: 'selected',
      models: 1,
      prices: 4,
      skipped: 0,
    })
  })
})
