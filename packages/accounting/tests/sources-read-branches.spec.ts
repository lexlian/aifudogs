// SPDX-License-Identifier: Apache-2.0
/**
 * Branch campaign for the pricing-source readers and loaders.
 *
 * Every case here reaches a condition the existing suite left partial or
 * uncovered: the two transports in `read.ts`, the unwrap/validation failures in
 * `genai-prices.ts` and `registry.ts`, and the defensive acquisition paths in
 * `catalog-source.ts` and `catalog.ts`. Assertions are on what a caller can
 * observe — the bytes and provenance returned, the refusal reported, the state
 * left behind — never on "it did not throw".
 *
 * Network and disk are injected wherever the source offers a seam. The only
 * real filesystem use is `readPriceDocumentFile`, which has no reader injection
 * point, and there it is confined to a fresh temporary directory.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  calculatedList,
  CatalogPriceSource,
  digestOf,
  FilePriceCatalogCache,
  genaiPricesLoader,
  loadPriceCatalog,
  loadRegistryPriceCatalog,
  normalisePin,
  PRICE_CATALOG_SOURCE,
  readPriceDocumentFile,
  readPriceDocumentWebsite,
  registryLoader,
  roundRate,
  skuId,
  suggestedFileName,
  unwrapGenaiPricesDocument,
} from '@aifudogs/gateway-accounting'
import type { LoadedDocument, PriceList } from '@aifudogs/gateway-accounting'

const INSTANT = '2026-11-27T09:00:00.000Z'
const EPOCH = '1970-01-01T00:00:00.000Z'
const PIN = `sha256:${'b'.repeat(64)}`

/** The directories created by this file, removed after every test. */
const directories: string[] = []

/** A fresh temporary directory, tracked for cleanup. */
async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'aifudogs-read-branches-'))
  directories.push(path)
  return path
}

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** A loaded document with an explicit digest, so the version seams are testable. */
function asDocument(body: string, uri: string, fetchedAt = INSTANT, digest = digestOf(bytesOf(body))): LoadedDocument {
  return {
    bytes: bytesOf(body),
    digest,
    uri,
    fetchedAt,
    transport: { kind: 'website', status: 200 },
  }
}

/** A minimal provider array that `loadPriceCatalog` validates. */
function providers(): unknown[] {
  return [{
    id: 'test-provider',
    models: [{ id: 'test-model', prices: { input_mtok: 1, output_mtok: 2 } }],
  }]
}

/** One registry row with a per-1K rate. */
function registryRow(id: string) {
  return { id, pricing: { inputPer1k: 1, outputPer1k: 2 } }
}

/** A minimal `fetch` response, with the validators the readers look for. */
function websiteResponse(
  body: string,
  overrides: {
    ok?: boolean
    status?: number
    statusText?: string
    etag?: string | null
    lastModified?: string | null
  } = {},
) {
  return {
    ok: overrides.ok ?? true,
    status: overrides.status ?? 200,
    statusText: overrides.statusText ?? 'OK',
    arrayBuffer: async () => bytesOf(body).buffer,
    headers: {
      get: (name: string): string | null => {
        const lower = name.toLowerCase()
        if (lower === 'etag') return overrides.etag ?? null
        if (lower === 'last-modified') return overrides.lastModified ?? null
        return null
      },
    },
  }
}

/** Wrap a fake response in a `fetch` and record the request it received. */
function fetchOf(
  response: unknown,
  observe?: (url: string, init: RequestInit) => void,
): typeof globalThis.fetch {
  return (async (url: string, init: RequestInit) => {
    observe?.(url, init)
    return response
  }) as unknown as typeof globalThis.fetch
}

describe('readPriceDocumentFile — transport conditions (no reader is injected)', () => {
  it('reads a regular file and reports its digest, uri, clock and mtime', async () => {
    const path = join(await directory(), 'prices.json')
    await writeFile(path, '{"prices":1}')
    const document = await readPriceDocumentFile(path, { now: () => new Date(INSTANT) })

    expect(document.bytes).toEqual(bytesOf('{"prices":1}'))
    expect(document.digest).toBe(digestOf(bytesOf('{"prices":1}')))
    expect(document.uri).toBe(path)
    expect(document.fetchedAt).toBe(INSTANT)
    expect(document.transport).toMatchObject({ kind: 'file' })
    expect(typeof document.transport.mtimeMs).toBe('number')
  })

  it('uses the real clock when no clock is injected', async () => {
    const path = join(await directory(), 'prices.json')
    await writeFile(path, '[]')
    const before = Date.now()
    const document = await readPriceDocumentFile(path)
    const after = Date.now()
    expect(Date.parse(document.fetchedAt)).toBeGreaterThanOrEqual(before - 5_000)
    expect(Date.parse(document.fetchedAt)).toBeLessThanOrEqual(after + 5_000)
  })

  it('refuses a path that is not a regular file', async () => {
    const dir = await directory()
    await expect(readPriceDocumentFile(dir)).rejects.toThrow(
      `file price source: ${dir} is not a regular file`,
    )
  })

  it('refuses an empty file', async () => {
    const path = join(await directory(), 'empty.json')
    await writeFile(path, '')
    await expect(readPriceDocumentFile(path)).rejects.toThrow(
      `file price source: ${path} is empty`,
    )
  })
})

describe('readPriceDocumentWebsite — request and response conditions', () => {
  it('forwards headers and an external signal, and carries both HTTP validators', async () => {
    const url = 'https://prices.example/data.json'
    const requests: RequestInit[] = []
    const lastModified = 'Thu, 26 Nov 2026 00:00:00 GMT'
    const response = websiteResponse('{"ok":1}', { etag: '"v9"', lastModified })
    const document = await readPriceDocumentWebsite(url, {
      fetch: fetchOf(response, (_url, init) => requests.push(init)),
      timeoutMs: 250,
      signal: new AbortController().signal,
      headers: { authorization: 'Bearer t' },
      now: () => new Date(INSTANT),
    })

    expect(document.bytes).toEqual(bytesOf('{"ok":1}'))
    expect(document.digest).toBe(digestOf(bytesOf('{"ok":1}')))
    expect(document.uri).toBe(url)
    expect(document.fetchedAt).toBe(INSTANT)
    expect(document.transport).toEqual({ kind: 'website', status: 200, etag: '"v9"', lastModified })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.headers).toEqual({ authorization: 'Bearer t' })
    expect(requests[0]!.signal).toBeInstanceOf(AbortSignal)
    expect(requests[0]!.signal!.aborted).toBe(false)
  })

  it('uses the global fetch, the default budget and the real clock with no options', async () => {
    const url = 'https://prices.example/no-options.json'
    const requested: string[] = []
    vi.stubGlobal('fetch', fetchOf(websiteResponse('[]'), address => requested.push(address)))

    const document = await readPriceDocumentWebsite(url)

    expect(requested).toEqual([url])
    expect(document.bytes).toEqual(bytesOf('[]'))
    expect(document.transport).toEqual({ kind: 'website', status: 200 })
    expect(Number.isNaN(Date.parse(document.fetchedAt))).toBe(false)
  })

  it('propagates an already-aborted external signal into the request', async () => {
    let signal: AbortSignal | null | undefined
    const document = await readPriceDocumentWebsite('https://prices.example/cancelled.json', {
      fetch: fetchOf(websiteResponse('[]'), (_url, init) => { signal = init.signal }),
      signal: AbortSignal.abort(),
    })

    expect(document.uri).toBe('https://prices.example/cancelled.json')
    expect(signal?.aborted).toBe(true)
  })

  it('throws the status and statusText of a non-2xx response', async () => {
    const url = 'https://prices.example/unavailable.json'
    await expect(readPriceDocumentWebsite(url, {
      fetch: fetchOf(websiteResponse('nope', { ok: false, status: 503, statusText: 'Unavailable' })),
    })).rejects.toThrow(`website price source: ${url} returned 503 Unavailable`)
  })

  it('throws when a successful response has an empty body', async () => {
    const url = 'https://prices.example/empty.json'
    await expect(readPriceDocumentWebsite(url, {
      fetch: fetchOf(websiteResponse('')),
    })).rejects.toThrow(`website price source: ${url} returned an empty body`)
  })
})

describe('suggestedFileName — URL shapes', () => {
  it.each([
    ['https://prices.example/a/b/data.json', 'data.json'],
    ['https://prices.example/a/b/', 'b'],
    ['https://prices.example/', 'prices.json'],
  ])('suggests the last path segment of %s', (url, expected) => {
    expect(suggestedFileName(url)).toBe(expected)
  })
})

describe('the genai-prices unwrap and parse seams', () => {
  it('refuses every value that is neither an array nor a wrapper with a data array', () => {
    for (const value of [null, 42, 'data', { prices: [] }, { data: 'nope' }]) {
      expect(() => unwrapGenaiPricesDocument(value)).toThrow(/expected a provider array/)
    }
  })

  it('does not invent wrapper provenance when the data array has no siblings', () => {
    const data = providers()
    expect(unwrapGenaiPricesDocument({ data })).toEqual({ data })
  })

  it('refuses a body that is not JSON', async () => {
    const document = asDocument('<html>not found</html>', 'https://prices.example/404.json')
    await expect(genaiPricesLoader.parse(document)).rejects.toThrow(
      new RegExp(`genai-prices: ${document.uri} is not JSON`),
    )
  })

  it('wraps a catalog validation failure with the document identity and the cause', async () => {
    const document = asDocument(JSON.stringify([{ id: 'no-models' }]), 'https://prices.example/bad.json')
    await expect(genaiPricesLoader.parse(document)).rejects.toMatchObject({
      message: expect.stringMatching(/is not a genai-prices v2 document/),
      cause: { message: expect.stringMatching(/no "models" array/) },
    })
  })

  it('names the byte digest when neither the URL nor the wrapper declares a version', async () => {
    const body = JSON.stringify({ fetchedAt: INSTANT, data: providers() })
    const document = asDocument(body, 'https://prices.example/main.json')
    const parsed = await genaiPricesLoader.parse(document)

    expect(parsed.version).toBe(document.digest)
    expect(parsed.catalog.skus).toEqual([skuId({ provider: 'test-provider', model: 'test-model' })])
  })
})

describe('the registry loader seams', () => {
  it('names the uri when the document has no digest and no declared version', async () => {
    const uri = '/var/lib/aifudogs/registry.json'
    const parsed = await registryLoader.parse(asDocument('[]', uri, INSTANT, ''))

    expect(parsed.version).toBe(`registry@${uri}`)
    expect(parsed.catalog.source).toBe(`registry@${uri}`)
  })

  it('does not date a card from an empty fetch instant', async () => {
    const document = asDocument(JSON.stringify([registryRow('x')]), '/var/lib/aifudogs/registry.json', '')
    const parsed = await registryLoader.parse(document)
    const sku = skuId({ provider: 'local', model: 'x' })

    expect(parsed.catalog.cardAt(sku, new Date(INSTANT)).validFrom).toBe(EPOCH)
    expect(document.fetchedAt).toBe('')
  })
})

describe('CatalogPriceSource — acquisition defaults and refusals', () => {
  it('derives the file kind from a path and the seed id from the kind', () => {
    const file = new CatalogPriceSource({ path: 'prices.json' })
    expect(file.status()).toMatchObject({ id: 'default', kind: 'file', state: 'absent', origin: 'file' })

    const seed = new CatalogPriceSource({ kind: 'seed' })
    expect(seed.status()).toMatchObject({
      id: 'seed', kind: 'seed', state: 'absent', version: PRICE_CATALOG_SOURCE,
    })
  })

  it('reports the registry fallback version before a catalog exists', () => {
    const registry = new CatalogPriceSource({ kind: 'registry', id: 'local-registry' })
    expect(registry.status()).toMatchObject({ version: 'registry', id: 'local-registry' })
  })

  it('fails to start a registry source whose loader refused the document', async () => {
    const errors: unknown[] = []
    const source = new CatalogPriceSource({
      kind: 'registry', id: 'r', file: 'registry.json',
      readFile: async () => '[]',
      catalogLoader: async () => { throw new Error('loader refused') },
      onError: error => errors.push(error),
    })

    await expect(source.start()).rejects.toThrow('the registry price source "r" has no catalog')
    expect(errors).toHaveLength(1)
    expect(source.status()).toMatchObject({ stale: true, state: 'stale', lastError: 'loader refused' })
  })

  it('starts a non-acquiring declaration from the bundled seed', async () => {
    const reads: string[] = []
    const source = new CatalogPriceSource({
      selected: false,
      cache: {
        read: async () => { reads.push('cache'); return undefined },
        write: async () => { throw new Error('must not write') },
      },
      fetch: async () => { throw new Error('must not fetch') },
    })

    const catalog = await source.start()

    expect(catalog.models.length).toBeGreaterThan(1_000)
    expect(reads).toEqual([])
    expect(source.status()).toMatchObject({ delivery: 'bundled', state: 'inactive', stale: false })
  })

  it('keeps a mismatched cached document live but marks the source stale', async () => {
    const cachedDigest = `sha256:${'c'.repeat(64)}`
    const cache = {
      value: { source: 'cached-seed', fetchedAt: INSTANT, digest: cachedDigest, data: providers() },
      async read() { return this.value },
      async write(snapshot: never) { this.value = snapshot },
    }
    const errors: unknown[] = []
    const source = new CatalogPriceSource({
      cache, sha256: PIN, onError: error => errors.push(error),
    })

    await source.start()

    const status = source.status()
    expect(status).toMatchObject({
      delivery: 'cache', stale: true, state: 'stale', sha256: PIN, digest: cachedDigest,
    })
    expect(status.lastError).toContain(PIN)
    expect(status.lastError).toContain(cachedDigest)
    expect(errors).toHaveLength(1)
    expect(source.current()?.find(skuId({ provider: 'test-provider', model: 'test-model' }))).toBeDefined()
  })

  it('names "none" for a cached document that has no digest to compare with the pin', async () => {
    const cache = {
      value: { source: 'cached-seed', fetchedAt: INSTANT, data: providers() },
      async read() { return this.value },
      async write(snapshot: never) { this.value = snapshot },
    }
    const source = new CatalogPriceSource({ cache, sha256: PIN })

    await source.start()

    expect(source.status().lastError).toBe(`sha256 pin mismatch: expected ${PIN}, cached none`)
    expect(source.status()).toMatchObject({ stale: true, delivery: 'cache' })
  })

  it('reports a missing path for a file source and a missing file for a registry source', async () => {
    const file = new CatalogPriceSource({
      kind: 'file', readFile: async () => { throw new Error('must not read') },
    })
    await expect(file.refresh()).resolves.toBe(false)
    expect(file.status().lastError).toMatch(/needs a path/)
    expect(file.status().stale).toBe(true)

    const registry = new CatalogPriceSource({
      kind: 'registry', catalogLoader: async () => { throw new Error('must not load') },
    })
    await expect(registry.refresh()).resolves.toBe(false)
    expect(registry.status().lastError).toMatch(/needs a file/)
  })

  it('accepts a 304 without an ETag and keeps no revision', async () => {
    let requests = 0
    const source = new CatalogPriceSource({
      website: 'https://example.invalid/data.json',
      fetch: async () => {
        requests++
        return { ok: true, status: 304, text: async () => '' }
      },
    })
    await source.start()

    await expect(source.refresh()).resolves.toBe(true)

    expect(requests).toBe(1)
    expect(source.status().revision).toBeUndefined()
    expect(source.status().stale).toBe(false)
  })

  it('refuses an oversized body without swapping the catalog', async () => {
    const source = new CatalogPriceSource({
      maxBytes: 4,
      fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(providers()) }),
    })
    await source.start()
    const before = source.current()

    await expect(source.refresh()).resolves.toBe(false)

    expect(source.current()).toBe(before)
    expect(source.status().stale).toBe(true)
    expect(source.status().lastError).toMatch(/over the .*limit/)
  })

  it('refuses a registry source with no catalogLoader', async () => {
    const source = new CatalogPriceSource({
      kind: 'registry', file: 'registry.json', readFile: async () => '[]',
    })

    await expect(source.refresh()).resolves.toBe(false)

    expect(source.status().lastError).toMatch(/needs a catalogLoader/)
    expect(source.status().stale).toBe(true)
  })

  it('reports a non-Error failure verbatim', async () => {
    const source = new CatalogPriceSource({
      fetch: async () => { throw 'the mirror refused the connection' },
    })
    await source.start()

    await expect(source.refresh()).resolves.toBe(false)

    expect(source.status().lastError).toBe('the mirror refused the connection')
  })

  it('reads both optional transport fields from a cached snapshot', async () => {
    const path = join(await directory(), 'catalog.json')
    const full = {
      source: 'cached-seed',
      url: 'https://example.invalid/prices.json',
      digest: PIN,
      revision: '"v9"',
      fetchedAt: INSTANT,
      data: providers(),
    }
    await writeFile(path, JSON.stringify(full))
    await expect(new FilePriceCatalogCache(path).read()).resolves.toEqual(full)

    await writeFile(path, JSON.stringify({ fetchedAt: INSTANT, data: providers() }))
    const minimal = await new FilePriceCatalogCache(path).read()
    expect(minimal).toMatchObject({ source: PRICE_CATALOG_SOURCE, fetchedAt: INSTANT })
    expect(minimal).not.toHaveProperty('digest')
    expect(minimal).not.toHaveProperty('revision')
  })
})

describe('catalog validation guards reached through the public seams', () => {
  it('refuses a negative or non-finite rounding input and a non-positive quote', () => {
    expect(() => roundRate(-1)).toThrow(/finite non-negative/)
    expect(() => roundRate(Number.POSITIVE_INFINITY)).toThrow(/finite non-negative/)
    const list = { currency: 'USD', rates: { input: 1 }, origin: 'website', sourceId: 's' } as PriceList
    expect(() => calculatedList(list, 'CNY', { rate: 0, asOf: INSTANT })).toThrow(/positive rate/)
  })

  it('returns the source list for an identity conversion and skips absent rates', () => {
    const list = { currency: 'USD', rates: { input: 0.15 }, origin: 'website', sourceId: 's' } as PriceList
    expect(calculatedList(list, 'USD', { rate: 2, asOf: INSTANT })).toBe(list)

    const empty = { currency: 'USD', rates: {}, origin: 'website', sourceId: 's' } as PriceList
    expect(calculatedList(empty, 'CNY', { rate: 6.7, asOf: INSTANT }).rates).toEqual({})

    const partial = {
      currency: 'USD', rates: { input: 0.15, output: undefined }, origin: 'website', sourceId: 's',
    } as PriceList
    const converted = calculatedList(partial, 'CNY', { rate: 6.7, asOf: INSTANT })
    expect(converted.rates).toEqual({ input: 1.005 })
    expect(converted.rates).not.toHaveProperty('output')
  })

  it('names a non-JSON provider id in the structure refusal', async () => {
    await expect(loadPriceCatalog([{ id: Symbol('provider'), models: [] }])).rejects.toThrow(/got a symbol/)
  })

  it('accepts a tiered unit that declares only a base rate', async () => {
    const catalog = await loadPriceCatalog([{
      id: 'p',
      models: [{ id: 'base-only', prices: { input_mtok: { base: 3 }, output_mtok: { base: 15 } } }],
    }])
    const sku = skuId({ provider: 'p', model: 'base-only' })

    expect(catalog.cardAt(sku, new Date(INSTANT)).skus[sku]).toMatchObject({
      inputPer1M: 3, outputPer1M: 15,
    })
  })

  it('sorts priced and refused rows by SKU in both directions', async () => {
    const catalog = await loadPriceCatalog([{
      id: 'p',
      models: [
        { id: 'z-good', prices: { input_mtok: 1, output_mtok: 2 } },
        { id: 'a-good', prices: { input_mtok: 1, output_mtok: 2 } },
        { id: 'm-good', prices: { input_mtok: 1, output_mtok: 2 } },
        { id: 'z-bad', prices: { input_mtok: 'x', output_mtok: 2 } },
        { id: 'a-bad', prices: { input_mtok: 'x', output_mtok: 2 } },
        { id: 'm-bad', prices: { input_mtok: 'x', output_mtok: 2 } },
        // Two refusals of the same SKU: the skip sort must compare equal keys.
        { id: 'a-bad', prices: { input_mtok: 'y', output_mtok: 2 } },
      ],
    }])

    expect(catalog.skus).toEqual(['a-good', 'm-good', 'z-good'].map(model => skuId({ provider: 'p', model })))
    expect(catalog.skipped.map(skip => skip.sku)).toEqual(
      ['a-bad', 'a-bad', 'm-bad', 'z-bad'].map(model => skuId({ provider: 'p', model })),
    )
  })

  it('rejects an invalid registry validFrom instant', async () => {
    await expect(loadRegistryPriceCatalog([], { validFrom: 'not-a-date' })).rejects.toThrow(
      /"validFrom" must be an ISO 8601 instant/,
    )
  })

  it('skips malformed registry tier arrays and tier rows with no rates', async () => {
    const catalog = await loadRegistryPriceCatalog([
      { id: 'empty-tiers', pricing: { inputPer1k: 1, outputPer1k: 2, tiers: [] } },
      { id: 'string-tiers', pricing: { inputPer1k: 1, outputPer1k: 2, tiers: 'x' } },
      { id: 'string-tier', pricing: { inputPer1k: 1, outputPer1k: 2, tiers: ['x'] } },
      { id: 'empty-tier', pricing: { inputPer1k: 1, outputPer1k: 2, tiers: [{ fromInputTokens: 100 }] } },
    ])

    expect(catalog.skus).toEqual([])
    expect(catalog.skipped).toHaveLength(4)
    expect(catalog.skipped.find(skip => skip.sku.includes('empty-tiers'))!.reason).toMatch(/non-empty array/)
    expect(catalog.skipped.find(skip => skip.sku.includes('string-tier'))!.reason).toMatch(/must be an object/)
    expect(catalog.skipped.find(skip => skip.sku.includes('empty-tier'))!.reason).toMatch(/declares no rates/)
  })

  it('refuses an unknown SKU and an invalid instant from a registry catalog', async () => {
    const catalog = await loadRegistryPriceCatalog([registryRow('x')])

    expect(() => catalog.cardAt('local:missing:-:-:text', new Date(INSTANT))).toThrow(/does not price SKU/)
    expect(() => catalog.cardAt(skuId({ provider: 'local', model: 'x' }), new Date(Number.NaN)))
      .toThrow(/invalid instant/)
  })

  it('sorts registry rows by SKU in both directions', async () => {
    const catalog = await loadRegistryPriceCatalog([registryRow('z'), registryRow('a'), registryRow('m')])
    expect(catalog.skus).toEqual(['a', 'm', 'z'].map(model => skuId({ provider: 'local', model })))
  })

  it('normalises a pin from either spelling', () => {
    expect(normalisePin('ABC')).toBe('sha256:abc')
    expect(normalisePin(PIN)).toBe(PIN)
  })
})
