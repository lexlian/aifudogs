// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { CatalogPriceSource, digestOfBytes, skuId } from '@aifudogs/gateway-accounting'
import type { CatalogSnapshot, PriceCatalogCache } from '@aifudogs/gateway-accounting'

/** An in-memory last-known-good cache. */
function memoryCache(): PriceCatalogCache & { value?: CatalogSnapshot } {
  return {
    async read() { return this.value },
    async write(snapshot) { this.value = snapshot },
  }
}

/** A minimal valid provider array. */
function data(): unknown[] {
  return [{
    id: 'test-provider',
    models: [{
      id: 'test-model',
      prices: { input_mtok: 1, output_mtok: 2, cache_write_mtok: 1.25, cache_write_1h_mtok: 2 },
    }],
  }]
}

describe('the catalog price source (D-BILL-2)', () => {
  it('starts from the bundled seed without a network call', async () => {
    const source = new CatalogPriceSource({
      fetch: async () => { throw new Error('must not fetch') },
    })
    const catalog = await source.start()
    expect(catalog.models.length).toBeGreaterThan(1_000)
    expect(source.status().stale).toBe(false)
  })

  it('validates a remote refresh, swaps it, and caches it', async () => {
    const cache = memoryCache()
    const source = new CatalogPriceSource({
      cache,
      now: () => new Date('2026-11-12T00:00:00.000Z'),
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify(data()),
      }),
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(true)
    const sku = skuId({ provider: 'test-provider', model: 'test-model' })
    expect(source.current()?.find(sku)).toBeDefined()
    expect(cache.value?.data).toEqual(data())
    expect(source.status().fetchedAt).toBe('2026-11-12T00:00:00.000Z')
  })

  it('refreshes a file source from a wrapper document and caches the provider array', async () => {
    const cache = memoryCache()
    const source = new CatalogPriceSource({
      id: 'local-file', kind: 'file', path: 'prices.json', selected: true, cache,
      readFile: async path => {
        expect(path).toBe('prices.json')
        return JSON.stringify({
          source: '@pydantic/genai-prices@0.2.3',
          fetchedAt: '2026-11-26T00:00:00.000Z',
          data: data(),
        })
      },
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(true)
    const sku = skuId({ provider: 'test-provider', model: 'test-model' })
    expect(source.current()?.find(sku)).toBeDefined()
    // The cached snapshot holds the array, not the wrapper, so the next boot's
    // `start()` validates it directly instead of falling back to the seed.
    expect(cache.value?.data).toEqual(data())
    const next = new CatalogPriceSource({
      id: 'local-file', kind: 'file', path: 'prices.json', cache,
      readFile: async () => { throw new Error('must not read') },
    })
    await next.start()
    expect(next.current()?.find(sku)).toBeDefined()
    expect(next.status().delivery).toBe('cache')
  })

  it('keeps the last good catalog and reports staleness when a refresh fails', async () => {
    const source = new CatalogPriceSource({
      fetch: async () => ({ ok: false, status: 503, text: async () => '' }),
    })
    await source.start()
    const before = source.current()
    await expect(source.refresh()).resolves.toBe(false)
    expect(source.current()).toBe(before)
    expect(source.status().stale).toBe(true)
  })

  it('ignores a cache that does not validate and falls back to the bundle', async () => {
    const cache = memoryCache()
    cache.value = { source: 'bad', fetchedAt: '2026-11-12T00:00:00.000Z', data: [{ nope: true }] }
    const source = new CatalogPriceSource({ cache })
    const catalog = await source.start()
    expect(catalog.models.length).toBeGreaterThan(1_000)
  })
})

/** One selected source, named honestly, with an independently pinned body. */
describe('price source selection and provenance', () => {
  it('never acquires an inactive declaration', async () => {
    let cacheReads = 0
    const source = new CatalogPriceSource({
      id: 'backup',
      selected: false,
      website: 'https://example.invalid/data.json',
      cache: {
        read: async () => { cacheReads++; return undefined },
        write: async () => { throw new Error('must not write') },
      },
      fetch: async () => { throw new Error('must not fetch') },
      readFile: async () => { throw new Error('must not read') },
    })
    await expect(source.refresh()).resolves.toBe(false)
    expect(cacheReads).toBe(0)
    expect(source.status()).toMatchObject({
      id: 'backup',
      selected: false,
      state: 'inactive',
      delivery: 'none',
      kind: 'website',
    })
  })

  it('refuses a body whose digest misses the pin, keeping last-known-good and going stale', async () => {
    const body = JSON.stringify(data())
    const errors: unknown[] = []
    const pin = `sha256:${'a'.repeat(64)}`
    const source = new CatalogPriceSource({
      id: 'upstream',
      website: 'https://example.invalid/4180b787d40399d6a66d03f00ce520752fb59e13/data.json',
      sha256: pin,
      fetch: async () => ({ ok: true, status: 200, text: async () => body }),
      onError: error => errors.push(error),
    })
    await source.start()
    const before = source.current()
    await expect(source.refresh()).resolves.toBe(false)
    expect(source.current()).toBe(before)
    expect(source.status()).toMatchObject({ state: 'stale', stale: true, sha256: pin })
    // The refused bytes never become the digest of the active document.
    expect(source.status().digest).toBeUndefined()
    expect((errors[0] as Error).message).toContain(digestOfBytes(body))
    expect((errors[0] as Error).message).toContain(pin)
  })

  it('keeps the ETag as a transport revision, never inside the digest', async () => {
    const body = JSON.stringify(data())
    let sent: Record<string, string> | undefined
    const source = new CatalogPriceSource({
      website: 'https://example.invalid/data.json',
      fetch: async (_url, init) => {
        sent = init.headers
        return {
          ok: true,
          status: 200,
          text: async () => body,
          headers: { get: name => name === 'etag' ? '"v7"' : null },
        }
      },
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(true)
    const status = source.status()
    expect(status.revision).toBe('"v7"')
    expect(status.digest).toBe(digestOfBytes(body))
    expect(status.digest).not.toContain('v7')
    expect(sent?.['accept-encoding']).toBe('identity')
  })

  it('uses the stored revision for a conditional GET and keeps the digest on 304', async () => {
    const body = JSON.stringify(data())
    const sent: Array<Record<string, string>> = []
    const source = new CatalogPriceSource({
      website: 'https://example.invalid/data.json',
      fetch: async (_url, init) => {
        sent.push(init.headers)
        return {
          ok: true,
          status: init.headers['if-none-match'] === '"v1"' ? 304 : 200,
          text: async () => body,
          headers: { get: () => '"v1"' },
        }
      },
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(true)
    expect(sent[0]?.['if-none-match']).toBeUndefined()
    const digest = source.status().digest
    await expect(source.refresh()).resolves.toBe(true)
    expect(sent[1]?.['if-none-match']).toBe('"v1"')
    expect(source.status().digest).toBe(digest)
    expect(source.status().stale).toBe(false)
  })

  it('reports the renamed website field and accepts the old url spelling', () => {
    expect(new CatalogPriceSource({ website: 'https://example.invalid/a.json' }).status().website)
      .toBe('https://example.invalid/a.json')
    // Wire compatibility: an old config's `url` still surfaces as `website`.
    expect(new CatalogPriceSource({ url: 'https://example.invalid/b.json' }).status().website)
      .toBe('https://example.invalid/b.json')
  })

  it('writes the legacy url spelling into the cached snapshot', async () => {
    const body = JSON.stringify(data())
    let written: { url?: string } | undefined
    const source = new CatalogPriceSource({
      url: 'https://example.invalid/data.json',
      cache: {
        read: async () => undefined,
        write: async snapshot => { written = snapshot as { url?: string } },
      },
      fetch: async () => ({ ok: true, status: 200, text: async () => body }),
    })
    await source.start()
    await expect(source.refresh()).resolves.toBe(true)
    expect(written?.url).toBe('https://example.invalid/data.json')
  })

  it('names a pinned ref in the version but labels a rolling main URL with its digest', async () => {
    const pinned = new CatalogPriceSource({ website: 'https://x.test/4180b787d40399d6a66d03f00ce520752fb59e13/data.json' })
    expect(pinned.status().version).toBe('4180b787d40399d6a66d03f00ce520752fb59e13')
    const main = new CatalogPriceSource({
      website: 'https://x.test/main/data.json',
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(data()) }),
    })
    await main.start()
    await main.refresh()
    expect(main.status().version).toBe(`main@${main.status().digest}`)
  })

  it('names the enforced body bound, not a hard-coded limit, when a body is oversized', async () => {
    const strict = new CatalogPriceSource({
      maxBytes: 4,
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(data()) }),
    })
    await strict.start()
    await expect(strict.refresh()).resolves.toBe(false)
    expect(strict.status().lastError).toMatch(/over the 4 bytes limit/)
    expect(strict.status().lastError).not.toMatch(/8 MiB/)

    // A bound that is an exact MiB/KiB multiple is rendered in that unit, a
    // fractional one in raw bytes; all name the enforced number, not a rounded one.
    for (const [maxBytes, rendered] of [
      [2_048, '2 KiB'],
      [1_500, '1500 bytes'],
      [1_048_576, '1 MiB'],
      [1_100_000, '1100000 bytes'],
    ] as const) {
      const sized = new CatalogPriceSource({
        maxBytes,
        fetch: async () => ({ ok: true, status: 200, text: async () => 'x'.repeat(maxBytes + 1) }),
      })
      await sized.start()
      await expect(sized.refresh()).resolves.toBe(false)
      expect(sized.status().lastError).toMatch(new RegExp(`over the ${rendered} limit`))
    }

    // The default path still reads as the documented 8 MiB.
    const fallback = new CatalogPriceSource({
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => 'x'.repeat(8 * 1024 * 1024 + 1),
      }),
    })
    await fallback.start()
    await expect(fallback.refresh()).resolves.toBe(false)
    expect(fallback.status().lastError).toMatch(/over the 8 MiB limit/)
  })
})
