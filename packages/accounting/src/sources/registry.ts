// SPDX-License-Identifier: Apache-2.0
/**
 * The `registry` loader — the pricing document authored alongside the model
 * registry (`config/registry.yaml` and its exported forms).
 *
 * Registry rates are per 1K tokens, so the mapping multiplies by 1,000; it
 * lives in `loadRegistryPriceCatalog()` rather than here, exactly as with the
 * `genai-prices` loader — one mapper is the only place that decides what
 * bills. This adapter only unwraps the bytes, names the version and carries
 * the provenance through.
 *
 * The version is the document's declared `version` when it has one, else the
 * digest of the bytes. `loadRegistryPriceCatalog()` prefixes it with
 * `registry@`, which is the string stamped on every card.
 */

import { loadRegistryPriceCatalog } from '../catalog.ts'
import type { PriceCatalog } from '../catalog.ts'
import type { LoadedDocument, ParsedPriceDocument, ParsePriceDocumentOptions, PriceSourceLoader } from './types.ts'

/** The loader id a source config names. */
export const REGISTRY_LOADER_ID = 'registry'

/** The document format this loader recognises. */
export const REGISTRY_FORMAT = 'registry/v1'

/** The prefix of a registry card version, shared with the catalog's `source`. */
const REGISTRY_SOURCE = 'registry'

/**
 * The unprefixed version a card must name.
 * @param document - the loaded document, whose digest names immutable bytes.
 * @param parsed - the parsed JSON, which may declare its own `version`.
 * @returns the declared version (a string or a finite number), else the digest
 *   (else the uri when no digest was supplied).
 */
function versionOf(document: LoadedDocument, parsed: unknown): string {
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const version = (parsed as Record<string, unknown>)['version']
    if (typeof version === 'string' && version.length > 0) return version
    if (typeof version === 'number' && Number.isFinite(version)) return String(version)
  }
  return document.digest.length > 0 ? document.digest : document.uri
}

/**
 * Parse a registry document.
 * @param document - the bytes and their provenance.
 * @param options - the source's default currency, passed to the catalog.
 * @returns the validated catalog plus the provenance to report.
 * @throws {Error} when the body is not JSON or not a registry-shaped document.
 */
async function parse(document: LoadedDocument, options?: ParsePriceDocumentOptions): Promise<ParsedPriceDocument> {
  const text = new TextDecoder().decode(document.bytes)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error(
      `${REGISTRY_LOADER_ID}: ${document.uri} is not JSON (${document.digest})`,
      { cause },
    )
  }
  const version = versionOf(document, parsed)
  let catalog: PriceCatalog
  try {
    catalog = await loadRegistryPriceCatalog(parsed, {
      ...(options?.defaultCurrency === undefined ? {} : { defaultCurrency: options.defaultCurrency }),
      version,
      ...(document.fetchedAt.length > 0 ? { validFrom: document.fetchedAt } : {}),
    })
  } catch (cause) {
    throw new Error(
      `${REGISTRY_LOADER_ID}: ${document.uri} is not a ${REGISTRY_FORMAT} document (${document.digest})`,
      { cause },
    )
  }
  return {
    loader: REGISTRY_LOADER_ID,
    format: REGISTRY_FORMAT,
    version: `${REGISTRY_SOURCE}@${version}`,
    digest: document.digest,
    uri: document.uri,
    fetchedAt: document.fetchedAt,
    catalog,
    skipped: catalog.skipped,
  }
}

/** The loader for a source with `kind: registry`. */
export const registryLoader: PriceSourceLoader = {
  id: REGISTRY_LOADER_ID,
  format: REGISTRY_FORMAT,
  parse,
}
