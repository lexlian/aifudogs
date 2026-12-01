// SPDX-License-Identifier: Apache-2.0
/**
 * The price-source acquisition record.
 *
 * The console does not show these rows yet; they exist so a deployment can
 * answer, after the fact, which document version it fetched and when. The
 * properties held here are the ones an operator will rely on: the committed
 * pointer only moves on an accepted document, every attempt is retained
 * newest-first, and one organization cannot read another's record.
 */

import { describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import type { PriceSourceFetchInput, PriceSourceStateInput } from '@aifudogs/gateway-control'

const scope = { orgId: 'acme' }
const NOW = new Date('2026-11-27T09:00:00.000Z')
const DIGEST = `sha256:${'2cf76cf8'.repeat(8)}`
const URL = 'https://raw.githubusercontent.com/pydantic/genai-prices/4180b787d40399d6a66d03f00ce520752fb59e13/prices/new_data/v2/data.json'

/** A migrated in-memory store with a pinned clock. */
async function fresh(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, { now: () => NOW })
}

/** The document state after a successful fetch. */
function state(overrides: Partial<PriceSourceStateInput> = {}): PriceSourceStateInput {
  return {
    sourceId: 'upstream',
    kind: 'website',
    url: URL,
    ref: '4180b787d40399d6a66d03f00ce520752fb59e13',
    loader: 'genai-prices',
    version: '4180b787d40399d6a66d03f00ce520752fb59e13',
    digest: DIGEST,
    etag: '"2cf76cf8"',
    bytes: 853_521,
    priced: 2_096,
    skipped: 297,
    fetchedAt: '2026-11-27T06:00:00.000Z',
    checkedAt: '2026-11-27T09:00:00.000Z',
    outcome: 'updated',
    ...overrides,
  }
}

/** An attempt that committed the document above. */
function attempt(overrides: Partial<PriceSourceFetchInput> = {}): PriceSourceFetchInput {
  return {
    sourceId: 'upstream',
    kind: 'website',
    url: URL,
    loader: 'genai-prices',
    version: '4180b787d40399d6a66d03f00ce520752fb59e13',
    digest: DIGEST,
    httpStatus: 200,
    bytes: 853_521,
    outcome: 'updated',
    priced: 2_096,
    skipped: 297,
    durationMs: 1_240,
    fetchedAt: '2026-11-27T06:00:00.000Z',
    ...overrides,
  }
}

describe('the price-source acquisition record', () => {
  it('commits a document and appends its attempt', async () => {
    const store = await fresh()
    await store.recordPriceSourceFetch(scope, attempt(), state())

    await expect(store.loadPriceSourceState(scope, 'upstream')).resolves.toEqual({
      sourceId: 'upstream',
      kind: 'website',
      url: URL,
      ref: '4180b787d40399d6a66d03f00ce520752fb59e13',
      loader: 'genai-prices',
      version: '4180b787d40399d6a66d03f00ce520752fb59e13',
      digest: DIGEST,
      etag: '"2cf76cf8"',
      encoding: 'identity',
      bytes: 853_521,
      priced: 2_096,
      skipped: 297,
      fetchedAt: '2026-11-27T06:00:00.000Z',
      checkedAt: '2026-11-27T09:00:00.000Z',
      nextCheckAt: null,
      outcome: 'updated',
      lastError: null,
      updatedAt: NOW.toISOString(),
    })
    const history = await store.listPriceSourceFetches(scope, 'upstream')
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ seq: 1, outcome: 'updated', httpStatus: 200, digest: DIGEST })
  })

  it('keeps the committed document when a revalidation changes nothing', async () => {
    const store = await fresh()
    await store.recordPriceSourceFetch(scope, attempt(), state())
    await store.recordPriceSourceFetch(
      scope,
      attempt({ httpStatus: 304, outcome: 'unchanged', bytes: undefined, durationMs: 90, fetchedAt: '2026-11-27T15:00:00.000Z' }),
      state({ outcome: 'unchanged', checkedAt: '2026-11-27T15:00:00.000Z', nextCheckAt: '2026-11-27T21:00:00.000Z' }),
    )

    const committed = await store.loadPriceSourceState(scope, 'upstream')
    expect(committed?.digest).toBe(DIGEST)
    expect(committed?.version).toBe('4180b787d40399d6a66d03f00ce520752fb59e13')
    // The document's fetch time is its own fact; the check time moves.
    expect(committed?.fetchedAt).toBe('2026-11-27T06:00:00.000Z')
    expect(committed?.checkedAt).toBe('2026-11-27T15:00:00.000Z')
    expect(committed?.outcome).toBe('unchanged')

    const history = await store.listPriceSourceFetches(scope, 'upstream')
    expect(history.map(row => row.outcome)).toEqual(['unchanged', 'updated'])
    expect(history[0]?.httpStatus).toBe(304)
  })

  it('records a failure without inventing a document', async () => {
    const store = await fresh()
    await store.recordPriceSourceFetch(scope, attempt({
      outcome: 'stale',
      httpStatus: 500,
      error: 'upstream returned 500',
      fetchedAt: '2026-11-27T09:00:00.000Z',
    }))

    await expect(store.loadPriceSourceState(scope, 'upstream')).resolves.toBeUndefined()
    const history = await store.listPriceSourceFetches(scope, 'upstream')
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({ outcome: 'stale', httpStatus: 500, error: 'upstream returned 500' })
  })

  it('lists one state row per source', async () => {
    const store = await fresh()
    await store.recordPriceSourceFetch(scope, attempt(), state())
    await store.recordPriceSourceFetch(
      scope,
      attempt({ sourceId: 'contract', kind: 'file', url: '/srv/prices/contract.json' }),
      state({ sourceId: 'contract', kind: 'file', url: '/srv/prices/contract.json', etag: undefined }),
    )

    const states = await store.listPriceSourceStates(scope)
    expect(states.map(row => row.sourceId)).toEqual(['contract', 'upstream'])
  })

  it('caps the retained history at the newest 200 attempts', async () => {
    const store = await fresh()
    for (let index = 1; index <= 203; index += 1) {
      await store.recordPriceSourceFetch(scope, attempt({
        fetchedAt: new Date(Date.parse('2026-11-27T00:00:00.000Z') + index * 60_000).toISOString(),
        outcome: 'unchanged',
        httpStatus: 304,
      }), state({ outcome: 'unchanged' }))
    }

    const history = await store.listPriceSourceFetches(scope, 'upstream', 1_000)
    expect(history).toHaveLength(200)
    expect(history[0]?.seq).toBe(203)
    expect(history.at(-1)?.seq).toBe(4)
  })

  it('does not leak one organization’s record into another', async () => {
    const store = await fresh()
    await store.recordPriceSourceFetch(scope, attempt(), state())

    await expect(store.loadPriceSourceState({ orgId: 'other' }, 'upstream')).resolves.toBeUndefined()
    await expect(store.listPriceSourceStates({ orgId: 'other' })).resolves.toEqual([])
    await expect(store.listPriceSourceFetches({ orgId: 'other' }, 'upstream')).resolves.toEqual([])
  })

  it('refuses an outcome the schema does not define', async () => {
    const store = await fresh()
    await expect(store.recordPriceSourceFetch(scope, attempt({ outcome: 'published' as never })))
      .rejects.toThrow()
  })
})
