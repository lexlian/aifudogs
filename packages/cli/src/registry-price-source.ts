// SPDX-License-Identifier: Apache-2.0
/**
 * The registry pricing source adapter.
 *
 * The accounting package owns the `PriceCatalog` shape and the `registry`
 * document loader; this module owns the registry domain types (which it
 * already loads for routing). It projects one descriptor per served target
 * into the loader's document and hands the bytes to `registryLoader.parse()`,
 * so the same validation and provenance rules apply as to any other source.
 *
 * No network and no second price clock: the bytes are already in memory from
 * `loadRegistry()`, which is the one read of `registry.yaml` at startup.
 */

import {
  asGatewayCurrency,
  digestOfBytes,
  registryLoader,
} from '@aifudogs/gateway-accounting'
import type { GatewayCurrency, LoadedDocument, PriceCatalog } from '@aifudogs/gateway-accounting'
import { ratesOf } from '@aifudogs/gateway-registry'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'

/** One row the registry loader understands. */
interface RegistryPriceRow {
  readonly id: string
  readonly provider: string
  readonly model?: string
  readonly currency?: string
  readonly pricing?: Readonly<Record<string, unknown>>
}

/**
 * Project one descriptor's per-target prices into loader rows.
 * @param models - the registry descriptors of the current generation.
 * @returns one row per served target; unpriced models have no rates and are
 *   skipped by the loader rather than priced at zero.
 */
function rowsOf(models: readonly ModelDescriptor[]): RegistryPriceRow[] {
  const rows: RegistryPriceRow[] = []
  for (const model of models) {
    const provider = model.targets[0]?.provider ?? 'local'
    for (const target of model.targets) {
      const pricing = model.pricing
      const canonical = pricing === undefined ? undefined : ratesOf(pricing)
      const row: Record<string, unknown> = {
        id: model.id,
        provider: target.provider ?? provider,
        ...(target.model !== undefined ? { model: target.model } : {}),
      }
      if (canonical !== undefined) {
        const rates: Record<string, unknown> = {}
        for (const [field, value] of Object.entries(canonical)) {
          if (value !== undefined) rates[field] = value
        }
        if (Object.keys(rates).length > 0) row.pricing = rates
      }
      rows.push(row as unknown as RegistryPriceRow)
    }
  }
  return rows
}

/**
 * The document bytes the registry loader parses.
 * @param models - the registry descriptors.
 * @param version - the registry generation stamped on every card.
 * @param now - the read instant.
 * @returns the loaded document with its digest and provenance.
 */
export function registryLoadedDocumentOf(
  models: readonly ModelDescriptor[],
  version: string,
  now = new Date(),
): LoadedDocument {
  const rows = rowsOf(models)
  const bytes = new TextEncoder().encode(JSON.stringify({ version, models: rows }))
  return {
    bytes,
    digest: digestOfBytes(bytes),
    uri: `registry@${version}`,
    fetchedAt: now.toISOString(),
    transport: { kind: 'file' },
  }
}

/**
 * The `CatalogPriceSource` loader hook for `kind: registry`.
 *
 * The raw file text is not parsed here — `loadRegistry()` already did once —
 * but its digest is what `CatalogPriceSource` reports, so the bytes that
 * produced the catalog are still named in provenance.
 * @param models - the loaded registry descriptors.
 * @param version - the registry generation.
 * @returns a loader that returns the validated registry catalog.
 */
export function registryCatalogLoaderOf(
  models: readonly ModelDescriptor[],
  version: string,
): (text: string, defaultCurrency?: string) => Promise<PriceCatalog> {
  return async (_text, defaultCurrency) => {
    const document = registryLoadedDocumentOf(models, version)
    const currency: GatewayCurrency | undefined = asGatewayCurrency(defaultCurrency)
    const parsed = await registryLoader.parse(document, currency === undefined ? {} : { defaultCurrency: currency })
    return parsed.catalog
  }
}
