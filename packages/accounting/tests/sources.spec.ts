import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  digestOf,
  GENAI_PRICES_LOADER_ID,
  genaiPricesLoader,
  isKnownPriceSourceLoader,
  knownPriceSourceLoaders,
  priceSourceLoader,
  readPriceDocumentFile,
  REGISTRY_FORMAT,
  REGISTRY_LOADER_ID,
  registryLoader,
  unwrapGenaiPricesDocument,
} from '@aifudogs/gateway-accounting'
import type { LoadedDocument } from '@aifudogs/gateway-accounting'

/**
 * The loader seam: one parser, two transports.
 *
 * The committed slice is a trimmed copy of `prices/new_data/v2/data.json`
 * (MIT, pydantic/genai-prices) taken 2026-11-27: an OpenAI flat entry, an
 * OpenAI entry with cache rates, and a tiered, date-constrained Anthropic
 * entry. Nothing here touches the network or the clock.
 */

const fixture = new URL('./fixtures/prices/genai-prices.slice.json', import.meta.url)
const bytes = new Uint8Array(readFileSync(fixture))
const INSTANT = '2026-11-27T09:00:00.000Z'

/** The same bytes, as if they had just been fetched from a pinned URL. */
function asWebsite(body: Uint8Array = bytes, uri = pinnedUrl()): LoadedDocument {
  return {
    bytes: body,
    digest: digestOf(body),
    uri,
    fetchedAt: INSTANT,
    transport: { kind: 'website', status: 200, etag: '"abc"' },
  }
}

/** A 40-hex ref, so the version must be the ref and not the digest. */
function pinnedUrl(): string {
  return `https://raw.githubusercontent.com/pydantic/genai-prices/${'a'.repeat(40)}/prices/new_data/v2/data.json`
}

describe('the genai-prices loader', () => {
  it('knows both registered loaders', () => {
    expect(knownPriceSourceLoaders()).toEqual([GENAI_PRICES_LOADER_ID, REGISTRY_LOADER_ID])
    expect(isKnownPriceSourceLoader(GENAI_PRICES_LOADER_ID)).toBe(true)
    expect(isKnownPriceSourceLoader(REGISTRY_LOADER_ID)).toBe(true)
    expect(isKnownPriceSourceLoader('litellm')).toBe(false)
    expect(() => priceSourceLoader('litellm')).toThrow(/unknown price source loader "litellm"/)
    expect(() => priceSourceLoader('litellm')).toThrow(/known loaders: genai-prices, registry/)
  })

  it('parses the same bytes identically from a file and from a URL', async () => {
    const fromDisk = await readPriceDocumentFile(new URL(fixture).pathname)
    const fromWeb = asWebsite()
    const diskParsed = await genaiPricesLoader.parse(fromDisk)
    const webParsed = await genaiPricesLoader.parse(fromWeb)

    expect(diskParsed.catalog.models).toEqual(webParsed.catalog.models)
    expect(diskParsed.catalog.skus).toEqual(webParsed.catalog.skus)
    expect(diskParsed.digest).toBe(webParsed.digest)
    expect(diskParsed.loader).toBe(GENAI_PRICES_LOADER_ID)
    expect(diskParsed.format).toBe('genai-prices/v2')
  })

  it('names the pinned ref when the URL has one, else the digest', async () => {
    const pinned = await genaiPricesLoader.parse(asWebsite())
    expect(pinned.version).toBe(`ref:${'a'.repeat(40)}`)

    const unpinned = await genaiPricesLoader.parse(
      asWebsite(bytes, 'https://raw.githubusercontent.com/pydantic/genai-prices/main/prices/new_data/v2/data.json'),
    )
    expect(unpinned.version).toBe(digestOf(bytes))
  })

  it('accepts the runtime cache wrapper unchanged', async () => {
    const wrapper = JSON.stringify({
      source: '@pydantic/genai-prices@0.2.3',
      url: pinnedUrl(),
      fetchedAt: '2026-11-26T09:50:50.819Z',
      data: JSON.parse(new TextDecoder().decode(bytes)),
    })
    const document: LoadedDocument = {
      bytes: new TextEncoder().encode(wrapper),
      digest: digestOf(new TextEncoder().encode(wrapper)),
      uri: '/var/lib/aifudogs/price-catalog.json',
      fetchedAt: INSTANT,
      transport: { kind: 'file', mtimeMs: 1 },
    }
    const parsed = await genaiPricesLoader.parse(document)
    expect(parsed.catalog.models).toHaveLength(3)
    expect(parsed.version).toBe('@pydantic/genai-prices@0.2.3')
    expect(unwrapGenaiPricesDocument(JSON.parse(wrapper)).data).toBeDefined()
  })

  it('refuses a document that is not a provider array', async () => {
    const body = new TextEncoder().encode(JSON.stringify({ prices: [] }))
    await expect(
      genaiPricesLoader.parse(asWebsite(body, 'https://prices.example/data.json')),
    ).rejects.toThrow(/genai-prices: .* is not a genai-prices v2 document/)
  })

  it('refuses a body that is not JSON', async () => {
    const body = new TextEncoder().encode('<html>not found</html>')
    await expect(genaiPricesLoader.parse(asWebsite(body))).rejects.toThrow(/is not JSON/)
  })

  it('passes the source default currency through to every parsed card', async () => {
    const parsed = await genaiPricesLoader.parse(asWebsite(), { defaultCurrency: 'CNY' })
    for (const model of parsed.catalog.models) {
      for (const card of model.cards) {
        expect(card.skus[model.sku]!.currency).toBe('CNY')
      }
    }
  })
})

describe('the registry loader', () => {
  /** A registry document, read from either transport. */
  function asDocument(body: unknown, uri = '/var/lib/aifudogs/registry.json'): LoadedDocument {
    const bytes = new TextEncoder().encode(JSON.stringify(body))
    return {
      bytes,
      digest: digestOf(bytes),
      uri,
      fetchedAt: INSTANT,
      transport: { kind: 'file', mtimeMs: 1 },
    }
  }

  const ROWS = [
    { id: 'mock-chat', pricing: { inputPer1k: 0.00015, outputPer1k: 0.0006 } },
    { id: 'bad', pricing: { inputPer1k: 'free', outputPer1k: 1 } },
  ]

  it('is resolved by priceSourceLoader and reports its own format', () => {
    expect(priceSourceLoader(REGISTRY_LOADER_ID)).toBe(registryLoader)
    expect(registryLoader.id).toBe('registry')
    expect(registryLoader.format).toBe(REGISTRY_FORMAT)
    expect(REGISTRY_FORMAT).toBe('registry/v1')
  })

  it('maps per-1K rates, dates the card from the document, and carries the skips', async () => {
    const document = asDocument({ models: ROWS })
    const parsed = await registryLoader.parse(document)

    expect(parsed.loader).toBe('registry')
    expect(parsed.format).toBe('registry/v1')
    expect(parsed.version).toBe(`registry@${document.digest}`)
    expect(parsed.digest).toBe(document.digest)
    expect(parsed.uri).toBe(document.uri)
    expect(parsed.fetchedAt).toBe(INSTANT)
    expect(parsed.catalog.source).toBe(`registry@${document.digest}`)
    expect(parsed.skipped).toBe(parsed.catalog.skipped)
    expect(parsed.skipped).toHaveLength(1)

    const sku = 'local:mock-chat:-:-:text'
    expect(parsed.catalog.skus).toEqual([sku])
    const card = parsed.catalog.cardAt(sku, new Date(INSTANT))
    expect(card.version).toBe(`registry@${document.digest}`)
    expect(card.validFrom).toBe(INSTANT)
    expect(card.skus[sku]).toMatchObject({ inputPer1M: 0.15, outputPer1M: 0.6 })
  })

  it('names the version the document declares instead of the digest', async () => {
    const withVersion = await registryLoader.parse(asDocument({ version: 'gen-7', models: ROWS }))
    expect(withVersion.version).toBe('registry@gen-7')
    expect(withVersion.catalog.cardAt('local:mock-chat:-:-:text', new Date()).version).toBe('registry@gen-7')

    const numeric = await registryLoader.parse(asDocument({ version: 1, models: ROWS }))
    expect(numeric.version).toBe('registry@1')
  })

  it('passes the source default currency through to every parsed card', async () => {
    const parsed = await registryLoader.parse(asDocument(ROWS.slice(0, 1)), { defaultCurrency: 'CNY' })
    const sku = 'local:mock-chat:-:-:text'
    expect(parsed.catalog.cardAt(sku, new Date()).skus[sku]!.currency).toBe('CNY')
  })

  it('refuses a body that is not JSON or not a registry document', async () => {
    const bytes = new TextEncoder().encode('<html>not found</html>')
    const notJson: LoadedDocument = {
      bytes,
      digest: digestOf(bytes),
      uri: '/var/lib/aifudogs/registry.json',
      fetchedAt: INSTANT,
      transport: { kind: 'file', mtimeMs: 1 },
    }
    await expect(registryLoader.parse(notJson)).rejects.toThrow(/registry: .* is not JSON/)
    await expect(registryLoader.parse(asDocument({ prices: [] })))
      .rejects.toThrow(/registry: .* is not a registry\/v1 document/)
  })
})
