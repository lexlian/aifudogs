// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { attributionBudgetTags, UsageAccumulator } from '@aifudogs/gateway-core'
import {
  JsonlLedger,
  priceRequestUsage,
  skuId,
  SqliteLedger,
} from '@aifudogs/gateway-accounting'
import type { LedgerRecord, RateCard } from '@aifudogs/gateway-accounting'

/**
 * Attribution survives the ledger.
 *
 * The settle step folds a failed attempt's provider-reported tokens into the
 * row's `usage`; the ledger must persist the attribution that explains it and
 * the billability guard must price the total, not just the last attempt.
 */

const sku = skuId({ provider: 'openai', model: 'gpt-4o' })

const card: RateCard = {
  version: 'attribution-1',
  validFrom: '1970-01-01T00:00:00Z',
  skus: {
    [sku]: { inputPer1M: 1_000_000, outputPer1M: 2_000_000 },
  },
}

/** A record shaped the way the HTTP layer settles one. */
function settledRecord(): LedgerRecord {
  const accumulator = new UsageAccumulator()
  accumulator.recordRoute('tier-fast', { model: 'gpt-4o', provider: 'openai', reason: 'tier' })
  accumulator.recordAttempt({
    model: 'gpt-4o-old',
    provider: 'openai',
    outcome: 'error',
    errorCode: 'upstream_error',
    usage: { inputTokens: 50, outputTokens: 0 },
  })
  accumulator.recordAttempt({ model: 'gpt-4o', provider: 'openai', outcome: 'ok' })
  accumulator.observe({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })
  const settled = accumulator.settle({ requestId: 'req-attr', tenant: 'acme', model: 'tier-fast' })
  const priced = priceRequestUsage(settled, sku, card)
  return {
    ...settled,
    costMicros: priced.contract.micros,
    rateCardVersion: priced.rateCardVersion,
    skuId: priced.skuId,
  }
}

describe('usage attribution in the ledger', () => {
  it('prices the settled total, including the failed attempt', () => {
    const row = settledRecord()
    // 60 input × $1/M + 5 output × $2/M.
    expect(row.costMicros).toBe(70_000_000)
    expect(row.requestedModel).toBe('tier-fast')
    expect(row.servedModel).toBe('gpt-4o')
    expect(row.model).toBe('gpt-4o')
    expect(row.routeReason).toBe('tier')
    expect(row.failoverCount).toBe(1)
    expect(row.attempts).toHaveLength(2)
    expect(row.estimated).toBe(false)
  })

  it('round-trips the attribution through JSONL and SQLite', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-attribution-'))
    const expected = settledRecord()
    try {
      const jsonl = new JsonlLedger(join(directory, 'usage.jsonl'))
      await jsonl.append(expected)
      const sqlite = new SqliteLedger(join(directory, 'usage.sqlite'))
      await sqlite.append(expected)

      for (const ledger of [jsonl, sqlite]) {
        const rows: LedgerRecord[] = []
        for await (const row of ledger.readAll()) rows.push(row)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toEqual(expected)
        expect(rows[0]?.attempts?.map(attempt => attempt.outcome)).toEqual(['error', 'ok'])
        expect(rows[0]?.attempts?.[0]?.usage).toEqual({ inputTokens: 50, outputTokens: 0 })
        await ledger.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('round-trips the 0-N budget tag lists through JSONL and SQLite (§3.5)', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-attribution-tags-'))
    const accumulator = new UsageAccumulator()
    accumulator.observe({ type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } })
    const row: LedgerRecord = {
      ...accumulator.settle({
        requestId: 'req-tags',
        tenant: 'acme',
        model: 'gpt-4o',
        attribution: {
          orgId: 'acme',
          path: 'acme/eng',
          budgetTagIds: ['bt-b', 'bt-a'],
          budgetTagNames: ['Team B', 'Team A'],
          budgetTagId: 'bt-b',
          budgetTagName: 'Team B',
        },
      }),
    }
    try {
      for (const ledger of [
        new JsonlLedger(join(directory, 'usage.jsonl')),
        new SqliteLedger(join(directory, 'usage.sqlite')),
      ]) {
        await ledger.append(row)
        const rows: LedgerRecord[] = []
        for await (const read of ledger.readAll()) rows.push(read)
        expect(rows).toHaveLength(1)
        expect(rows[0]?.attribution).toEqual(row.attribution)
        expect(attributionBudgetTags(rows[0]?.attribution)).toEqual({
          ids: ['bt-b', 'bt-a'],
          names: ['Team B', 'Team A'],
        })
        await ledger.close()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('keeps an unpriced row honest: no cost, and the reason', async () => {
    const accumulator = new UsageAccumulator()
    accumulator.recordRoute('tier-fast', { model: 'gpt-4o-next', provider: 'openai', reason: 'tier' })
    const row: LedgerRecord = {
      ...accumulator.settle({ requestId: 'req-unpriced', tenant: 'acme', model: 'tier-fast' }),
      unpricedReason: 'no rate card prices the served model "gpt-4o-next" (requested "tier-fast")',
    }
    const ledger = new SqliteLedger()
    await ledger.append(row)
    const rows: LedgerRecord[] = []
    for await (const read of ledger.readAll()) rows.push(read)
    await ledger.close()

    expect(rows[0]?.costMicros).toBeUndefined()
    expect(rows[0]?.unpricedReason).toMatch(/served model "gpt-4o-next"/)
  })
})
