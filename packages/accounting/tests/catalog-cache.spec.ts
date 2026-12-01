// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { REMOTE_DATA_JSON_URL } from '@pydantic/genai-prices'
import {
  CatalogPriceSource,
  FilePriceCatalogCache,
  PRICE_CATALOG_SOURCE,
  skuId,
} from '@aifudogs/gateway-accounting'

/**
 * The durable catalog cache and the refresh defaults (D-BILL-2).
 *
 * A cache that is missing, torn, or does not validate is the normal first-boot
 * case: it is ignored, the bundled seed is used, and the reason is reported.
 * A refresh that never names a fetch implementation still uses the package's
 * published URL.
 */

/** A minimal valid provider array. */
function data(): unknown[] {
  return [{
    id: 'test-provider',
    models: [{ id: 'test-model', prices: { input_mtok: 1, output_mtok: 2 } }],
  }]
}

/** A fresh directory for one test. */
async function directory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'aifudogs-catalog-'))
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the file catalog cache', () => {
  it('writes a snapshot atomically and reads it back unchanged', async () => {
    const path = join(await directory(), 'nested', 'catalog.json')
    const cache = new FilePriceCatalogCache(path)
    const snapshot = {
      source: PRICE_CATALOG_SOURCE,
      url: 'https://example.invalid/prices.json',
      fetchedAt: '2026-11-12T00:00:00.000Z',
      data: data(),
    }
    await cache.write(snapshot)
    await expect(cache.read()).resolves.toEqual(snapshot)
  })

  it('ignores a cache that is not JSON, lacks a fetch instant, or lacks data', async () => {
    const dir = await directory()
    const path = join(dir, 'catalog.json')
    const cache = new FilePriceCatalogCache(path)
    for (const text of ['not json', '{}', '{"fetchedAt":"2026-11-12T00:00:00.000Z"}']) {
      await writeFile(path, text)
      await expect(cache.read(), text).resolves.toBeUndefined()
    }
  })

  it('fills in the packaged source when a cached snapshot names none', async () => {
    const path = join(await directory(), 'catalog.json')
    await writeFile(path, JSON.stringify({ fetchedAt: '2026-11-12T00:00:00.000Z', data: data() }))
    await expect(new FilePriceCatalogCache(path).read()).resolves.toEqual({
      source: PRICE_CATALOG_SOURCE,
      fetchedAt: '2026-11-12T00:00:00.000Z',
      data: data(),
    })
  })
})

describe('the catalog source status', () => {
  it('reports no fetch instant or age before a catalog is loaded', () => {
    const status = new CatalogPriceSource().status()
    expect(status).toMatchObject({
      source: PRICE_CATALOG_SOURCE,
      id: 'default',
      kind: 'website',
      selected: true,
      state: 'absent',
      origin: 'website',
      delivery: 'none',
      stale: false,
    })
    expect(status.fetchedAt).toBeUndefined()
    expect(status.ageSeconds).toBeUndefined()
  })

  it('ages a cached catalog from the injected clock', async () => {
    const cache = new FilePriceCatalogCache(join(await directory(), 'catalog.json'))
    await cache.write({
      source: PRICE_CATALOG_SOURCE,
      fetchedAt: '2026-11-12T00:00:00.000Z',
      data: data(),
    })
    const source = new CatalogPriceSource({
      cache,
      now: () => new Date('2026-11-12T01:02:03.000Z'),
    })
    await source.start()
    expect(source.current()?.find(skuId({ provider: 'test-provider', model: 'test-model' }))).toBeDefined()
    expect(source.status()).toMatchObject({
      source: PRICE_CATALOG_SOURCE,
      fetchedAt: '2026-11-12T00:00:00.000Z',
      ageSeconds: 3_723,
      delivery: 'cache',
      stale: false,
    })
  })

  it('reports why a cached catalog was ignored and falls back to the bundle', async () => {
    const errors: unknown[] = []
    const cache = new FilePriceCatalogCache(join(await directory(), 'catalog.json'))
    await cache.write({
      source: 'torn',
      fetchedAt: '2026-11-12T00:00:00.000Z',
      data: [{ nope: true }],
    })
    const source = new CatalogPriceSource({ cache, onError: error => errors.push(error) })
    const catalog = await source.start()
    expect(catalog.models.length).toBeGreaterThan(1_000)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toMatch(/must be a non-empty string/)
    expect(source.status().fetchedAt).toBeUndefined()
  })
})

describe('the catalog refresh defaults', () => {
  it('starts the seed and fetches the package URL through the global fetch', async () => {
    const requested: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      requested.push(url)
      return { ok: true, status: 200, text: async () => JSON.stringify(data()) }
    })
    const source = new CatalogPriceSource()
    await expect(source.refresh()).resolves.toBe(true)
    expect(requested).toEqual([REMOTE_DATA_JSON_URL])
    expect(source.current()?.find(skuId({ provider: 'test-provider', model: 'test-model' }))).toBeDefined()
    const fetchedAt = source.status().fetchedAt
    expect(typeof fetchedAt).toBe('string')
    expect(Number.isNaN(Date.parse(fetchedAt!))).toBe(false)
  })

  it('reports the HTTP status that failed a refresh', async () => {
    const errors: unknown[] = []
    const source = new CatalogPriceSource({
      fetch: async () => ({ ok: false, status: 503, text: async () => '' }),
      onError: error => errors.push(error),
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(false)
    expect((errors[0] as Error).message).toMatch(/answered 503/)
  })
})
