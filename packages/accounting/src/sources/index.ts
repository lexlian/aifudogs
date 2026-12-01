// SPDX-License-Identifier: Apache-2.0
/**
 * The loader registry: the one map from a source config's `loader:` to the
 * adapter that understands that document.
 *
 * Adding a vendor sheet is a new file plus an entry here; the config shape does
 * not change. An unknown id is refused with the known ids listed, because a
 * source that silently parses nothing is the failure mode this seam exists to
 * prevent.
 */

import { GENAI_PRICES_FORMAT, GENAI_PRICES_LOADER_ID, genaiPricesLoader } from './genai-prices.ts'
import { REGISTRY_FORMAT, REGISTRY_LOADER_ID, registryLoader } from './registry.ts'
import type { PriceSourceLoader } from './types.ts'

/** Every configurable loader, keyed by id. */
const LOADERS: ReadonlyMap<string, PriceSourceLoader> = new Map([
  [GENAI_PRICES_LOADER_ID, genaiPricesLoader],
  [REGISTRY_LOADER_ID, registryLoader],
])

/** The loader ids a config may name, ordered. */
export function knownPriceSourceLoaders(): readonly string[] {
  return [...LOADERS.keys()].sort()
}

/**
 * Look a loader up by id.
 * @param id - the `loader:` value from a source config.
 * @returns the loader.
 * @throws {Error} naming the unknown id and the ids that exist.
 */
export function priceSourceLoader(id: string): PriceSourceLoader {
  const loader = LOADERS.get(id)
  if (loader === undefined) {
    throw new Error(
      `unknown price source loader "${id}"; known loaders: ${knownPriceSourceLoaders().join(', ')}`,
    )
  }
  return loader
}

/**
 * Whether a value names a known loader.
 * @param id - the candidate id.
 * @returns `true` when the registry has it.
 */
export function isKnownPriceSourceLoader(id: string): boolean {
  return LOADERS.has(id)
}

export { genaiPricesLoader, GENAI_PRICES_FORMAT, GENAI_PRICES_LOADER_ID }
export { registryLoader, REGISTRY_FORMAT, REGISTRY_LOADER_ID }
export type { SourceTransport, LoadedDocument, ParsedPriceDocument, ParsePriceDocumentOptions, PriceSourceLoader } from './types.ts'
export {
  DEFAULT_TIMEOUT_MS,
  digestOf,
  readPriceDocumentFile,
  readPriceDocumentWebsite,
  suggestedFileName,
} from './read.ts'
export type { ReadFileOptions, ReadWebsiteOptions } from './read.ts'
export type { GenaiPricesDocument } from './genai-prices.ts'
export { unwrapGenaiPricesDocument } from './genai-prices.ts'
