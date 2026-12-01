// SPDX-License-Identifier: Apache-2.0
/**
 * The `genai-prices` loader — the v2 provider array published by
 * `pydantic/genai-prices`.
 *
 * It accepts the raw array, the gateway's own cache wrapper
 * (`{source, url, fetchedAt, data}`, which is what `<dataDir>/price-catalog.json`
 * already is), and the slim variant. It deliberately does **not** map prices:
 * `loadPriceCatalog()` is the one place that validates the upstream schema and
 * builds effective-dated cards, and a second mapper would eventually disagree
 * with it about what bills.
 *
 * Units: every `*_mtok` key is a price per million tokens, which is the
 * gateway's internal unit, so this loader performs no multiplication.
 */

import { loadPriceCatalog, PRICE_CATALOG_SOURCE } from '../catalog.ts'
import type { PriceCatalog } from '../catalog.ts'
import type { LoadedDocument, ParsedPriceDocument, ParsePriceDocumentOptions, PriceSourceLoader } from './types.ts'

/** The loader id a source config names. */
export const GENAI_PRICES_LOADER_ID = 'genai-prices'

/** The document format this loader recognises. */
export const GENAI_PRICES_FORMAT = 'genai-prices/v2'

/** A document after unwrapping: the provider array plus whatever it declared. */
export interface GenaiPricesDocument {
  /** The untrusted provider array, validated by `loadPriceCatalog()`. */
  readonly data: unknown
  /** The ingestion source the wrapper declared, when it is a cache file. */
  readonly source?: string
  /** The URL the wrapper recorded, when it is a cache file. */
  readonly url?: string
  /** When the wrapper's fetch completed, when it is a cache file. */
  readonly fetchedAt?: string
}

/** A 40-hex git ref in a URL path — the only pin that names immutable bytes. */
const PINNED_REF = /\/([0-9a-f]{40})\//

/**
 * Unwrap either a raw provider array or the gateway's cache wrapper.
 * @param value - the parsed JSON.
 * @returns the array and the wrapper's declared provenance, when it had any.
 * @throws {Error} when the value is neither shape.
 */
export function unwrapGenaiPricesDocument(value: unknown): GenaiPricesDocument {
  if (Array.isArray(value)) return { data: value }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    if (Array.isArray(record.data)) {
      return {
        data: record.data,
        ...(typeof record.source === 'string' ? { source: record.source } : {}),
        ...(typeof record.url === 'string' ? { url: record.url } : {}),
        ...(typeof record.fetchedAt === 'string' ? { fetchedAt: record.fetchedAt } : {}),
      }
    }
  }
  throw new Error(
    `${GENAI_PRICES_LOADER_ID}: expected a provider array or a { data: [...] } cache wrapper`,
  )
}

/**
 * The version a card must name: the pinned ref when the URL has one, else the
 * wrapper's declared source, else the digest of the bytes themselves.
 * @param document - the loaded document.
 * @param wrapped - the unwrapped payload.
 * @returns a version string that describes where the numbers came from.
 */
function versionOf(document: LoadedDocument, wrapped: GenaiPricesDocument): string {
  const pinned = PINNED_REF.exec(document.uri)
  if (pinned !== null) return `ref:${pinned[1]}`
  if (wrapped.source !== undefined) return wrapped.source
  return document.digest
}

/**
 * Parse a `genai-prices` document.
 * @param document - the bytes and their provenance.
 * @param options - the source's default currency, passed to `loadPriceCatalog`.
 * @returns the validated catalog plus the provenance to report.
 * @throws {Error} when the body is not JSON or not a provider array.
 */
async function parse(document: LoadedDocument, options?: ParsePriceDocumentOptions): Promise<ParsedPriceDocument> {
  const text = new TextDecoder().decode(document.bytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(
      `${GENAI_PRICES_LOADER_ID}: ${document.uri} is not JSON (${document.digest})`,
      { cause },
    )
  }
  const wrapped = (() => {
    try {
      return unwrapGenaiPricesDocument(parsed)
    } catch (cause) {
      throw new Error(
        `${GENAI_PRICES_LOADER_ID}: ${document.uri} is not a genai-prices v2 document (${document.digest})`,
        { cause },
      )
    }
  })()
  let catalog: PriceCatalog
  try {
    catalog = await loadPriceCatalog(wrapped.data, options)
  } catch (cause) {
    throw new Error(
      `${GENAI_PRICES_LOADER_ID}: ${document.uri} is not a genai-prices v2 document (${document.digest})`,
      { cause },
    )
  }
  return {
    loader: GENAI_PRICES_LOADER_ID,
    format: GENAI_PRICES_FORMAT,
    version: versionOf(document, wrapped),
    digest: document.digest,
    uri: document.uri,
    fetchedAt: document.fetchedAt,
    catalog,
    skipped: catalog.skipped,
  }
}

/** The one external loader that ships in v1. */
export const genaiPricesLoader: PriceSourceLoader = {
  id: GENAI_PRICES_LOADER_ID,
  format: GENAI_PRICES_FORMAT,
  parse,
}

/** The version the bundled seed would report, for a `seed` origin's status. */
export const GENAI_PRICES_SEED_VERSION = PRICE_CATALOG_SOURCE
