// SPDX-License-Identifier: Apache-2.0
/**
 * The registry pricing source adapter.
 *
 * The registry's per-1K rates are the numbers operators author. This test
 * proves the adapter projects them into the accounting loader, stamps the
 * declared currency, multiplies to per-1M and leaves a currency-only model
 * unpriced rather than free.
 *
 * It reads a committed fixture, not an operator's deployment: a unit test that
 * reads live deployment material asserts whatever that deployment happens to
 * say, and breaks when the deployment changes. The fixture carries the shapes
 * the adapter must handle — a declared currency, a missing one, cache rates, a
 * long-context tier and an unpriced row.
 */

import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadRegistry } from '../src/registry-config.ts'
import { registryCatalogLoaderOf, registryLoadedDocumentOf } from '../src/registry-price-source.ts'

const root = resolve(import.meta.dirname, '../../..')
const registry = loadRegistry(resolve(root, 'packages/cli/tests/fixtures/registry-price-source.yaml'))

describe('registry pricing source', () => {
  it('loads a document whose bytes carry the generation and a sha256 digest', () => {
    const document = registryLoadedDocumentOf(registry.models, 'gen-7')
    expect(document.uri).toBe('registry@gen-7')
    expect(document.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(document.transport).toEqual({ kind: 'file' })
    expect(JSON.parse(new TextDecoder().decode(document.bytes))).toMatchObject({ version: 'gen-7' })
  })

  it('projects registry rates to per-1M CNY cards and skips unpriced models', async () => {
    const catalog = await registryCatalogLoaderOf(registry.models, 'gen-7')('', 'USD')
    expect(catalog.models.length).toBe(4)
    // The currency-only model is recorded as skipped, not priced at zero.
    expect(catalog.skipped).toEqual([{
      reason: 'the registry model "fixture-unpriced": no pricing rates: a model with no rates is unpriced, not free',
      sku: 'fixture-provider:fixture-unpriced-2026-01-01:-:-:text',
    }])
    const priced = catalog.find('fixture-provider:fixture-priced-2026-01-01:-:-:text')
    expect(priced?.cards[0]?.version).toBe('registry@gen-7')
    // The declared currency wins over the source default.
    expect(priced?.cards[0]?.skus['fixture-provider:fixture-priced-2026-01-01:-:-:text']).toMatchObject({
      inputPer1M: 100,
      outputPer1M: 100,
      currency: 'CNY',
    })
    // A currency-only block has no card: unpriced, not zero-priced.
    expect(catalog.find('fixture-provider:fixture-unpriced-2026-01-01:-:-:text')).toBeUndefined()
  })

  it('honours the source default currency only for rows without one', async () => {
    const declared = await registryCatalogLoaderOf(registry.models, 'gen-7')('', 'CNY')
    for (const model of declared.models) {
      const rate = Object.values(model.cards[0]!.skus)[0]!
      expect(rate.currency).toBe('CNY')
    }

    // The same document under a different default: the rows that name a
    // currency keep it, and only the row that names none takes the default.
    const defaulted = await registryCatalogLoaderOf(registry.models, 'gen-7')('', 'USD')
    const rateOf = (sku: string): string | undefined =>
      Object.values(defaulted.find(sku)?.cards[0]?.skus ?? {})[0]?.currency
    expect(rateOf('fixture-provider:fixture-priced-2026-01-01:-:-:text')).toBe('CNY')
    expect(rateOf('fixture-provider:fixture-default-currency-2026-01-01:-:-:text')).toBe('USD')
  })
})
