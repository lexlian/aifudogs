import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { RequestUsage } from '@aifudogs/gateway-core'
import {
  JsonlLedger,
  LedgerWriter,
  SqliteLedger,
  canonicalFromClasses,
  classesFromCanonical,
  formatMoney,
  money,
  normalizeUsage,
  priceBillable,
  priceClasses,
  selectRateCard,
  skuId,
  validateUsageShape,
} from '@aifudogs/gateway-accounting'
import type { LedgerRecord, RateCard, UsageLedger } from '@aifudogs/gateway-accounting'

/**
 * Usage normalization, the ledger, the buffered
 * writer, the estimator, and the cost composition
 */

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/usage/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>

const card: RateCard = {
  version: '2026-11-01',
  validFrom: '2026-11-01T00:00:00.000Z',
  skus: {
    'openai:gpt-test:snap:us:text': {
      inputPer1M: 10,
      outputPer1M: 30,
      cacheReadPer1M: 1,
      cacheWritePer1M: 12.5,
    },
  },
}

/** A settled record the ledger accepts. */
function record(requestId: string, overrides: Partial<RequestUsage> = {}): LedgerRecord {
  return {
    requestId,
    tenant: 'acme',
    model: 'gpt-test',
    usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-10T00:00:00.000Z',
    completedAt: '2026-11-10T00:00:01.000Z',
    durationMs: 1_000,
    ...overrides,
  }
}

describe('provider usage normalization', () => {
  it('normalizes the OpenAI shape with disjoint classes', () => {
    const raw = fixture('openai')
    expect(validateUsageShape('openai', raw)).toEqual({ ok: true, unknown: [] })
    expect(normalizeUsage('openai', raw)).toEqual({
      input: 400,
      cacheRead: 600,
      cacheWrite: 0,
      output: 200,
      reasoning: 40,
      total: 1_200,
    })
  })

  it('normalizes the Anthropic shape', () => {
    const raw = fixture('anthropic')
    expect(validateUsageShape('anthropic', raw)).toEqual({ ok: true, unknown: [] })
    expect(normalizeUsage('anthropic', raw)).toEqual({
      input: 400,
      cacheRead: 600,
      cacheWrite: 50,
      cacheWriteTtls: [{ ttl: '5m', tokens: 50 }],
      output: 200,
      reasoning: 0,
      total: 1_250,
    })
  })

  it('reads OpenAI cache writes and a 1-hour Anthropic write as distinct classes', () => {
    const openai = {
      prompt_tokens: 1_000,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 300 },
    }
    expect(normalizeUsage('openai', openai)).toMatchObject({
      input: 500,
      cacheRead: 200,
      cacheWrite: 300,
      cacheWriteTtls: [{ ttl: '30m', tokens: 300 }],
    })
    const anthropic = {
      input_tokens: 10,
      output_tokens: 20,
      cache_creation_input_tokens: 300,
      cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 },
    }
    expect(normalizeUsage('anthropic', anthropic)).toMatchObject({
      cacheWrite: 300,
      cacheWriteTtls: [
        { ttl: '5m', tokens: 100 },
        { ttl: '1h', tokens: 200 },
      ],
    })
  })

  it('normalizes the oMLX shape and ignores its telemetry fields', () => {
    const raw = fixture('omlx')
    expect(validateUsageShape('omlx', raw)).toEqual({ ok: true, unknown: [] })
    expect(normalizeUsage('omlx', raw)).toEqual({
      input: 13,
      cacheRead: 0,
      cacheWrite: 0,
      output: 6,
      reasoning: 0,
      total: 19,
    })
  })

  it('fails the conformance check on schema drift', () => {
    const raw = { ...fixture('openai'), brand_new_counter: 1 }
    expect(validateUsageShape('openai', raw)).toEqual({ ok: false, unknown: ['brand_new_counter'] })
  })

  it('round-trips canonical usage without double counting the cache', () => {
    const classes = classesFromCanonical({
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 600,
      totalTokens: 1_200,
    })
    expect(classes).toMatchObject({ input: 400, cacheRead: 600, output: 200 })
    expect(canonicalFromClasses(classes)).toMatchObject({ inputTokens: 1_000, outputTokens: 200 })
  })
})

describe('rate cards and cost composition', () => {
  const sku = skuId({ provider: 'openai', model: 'gpt-test', snapshot: 'snap', region: 'us' })

  it('selects the effective-dated card in force', () => {
    const older: RateCard = { ...card, version: 'old', validFrom: '2026-01-01T00:00:00.000Z', validTo: '2026-11-01T00:00:00.000Z' }
    expect(selectRateCard([older, card], new Date('2026-10-01T00:00:00.000Z')).version).toBe('old')
    expect(selectRateCard([older, card], new Date('2026-11-10T00:00:00.000Z')).version).toBe('2026-11-01')
    expect(() => selectRateCard([card], new Date('2020-01-01T00:00:00.000Z'))).toThrow(/no rate card/)
  })

  it('prices token classes at integer micro-dollars', () => {
    const priced = priceClasses(
      { input: 1_000, cacheRead: 600, cacheWrite: 50, output: 200, reasoning: 0 },
      sku,
      card,
    )
    // 1,000 × $10/M + 600 × $1/M + 50 × $12.5/M + 200 × $30/M
    expect(priced.list.micros).toBe(10_000 + 600 + 625 + 6_000)
    expect(priced.effective).toEqual(priced.list)
    expect(priced.contract).toEqual(priced.list)
    expect(formatMoney(priced.list)).toBe('$0.017225')
  })

  it('selects a long-context tier from the request\'s total input (D33)', () => {
    const tiered: RateCard = {
      version: 'tiered-1',
      validFrom: '1970-01-01T00:00:00.000Z',
      skus: {
        [sku]: {
          inputPer1M: 3,
          outputPer1M: 15,
          cacheReadPer1M: 0.3,
          tiers: [{ fromInputTokens: 200_000, inputPer1M: 6, outputPer1M: 22.5, cacheReadPer1M: 0.6 }],
        },
      },
    }
    const below = priceClasses({ input: 100_000, cacheRead: 0, cacheWrite: 0, output: 1_000, reasoning: 0 }, sku, tiered)
    expect(below.list.micros).toBe(300_000 + 15_000)
    expect(below.tierFromInputTokens).toBeUndefined()

    const above = priceClasses({ input: 250_000, cacheRead: 0, cacheWrite: 0, output: 1_000, reasoning: 0 }, sku, tiered)
    expect(above.list.micros).toBe(1_500_000 + 22_500)
    expect(above.tierFromInputTokens).toBe(200_000)

    // Cache-read and cache-write tokens count toward the boundary.
    const cached = priceClasses({ input: 100_000, cacheRead: 100_000, cacheWrite: 10, output: 0, reasoning: 0 }, sku, tiered)
    expect(cached.tierFromInputTokens).toBe(200_000)
    expect(cached.list.micros).toBe(600_000 + 60_000 + 60)
  })

  it('prices cache-write TTL classes at their own rates without double counting', () => {
    const card: RateCard = {
      version: 'ttl-1',
      validFrom: '1970-01-01T00:00:00Z',
      skus: {
        'p:m:-:-:text': {
          inputPer1M: 1,
          outputPer1M: 2,
          cacheWritePer1M: 1.25,
          cacheWrite1hPer1M: 2,
        },
      },
    }
    const priced = priceClasses({
      input: 0,
      cacheRead: 0,
      cacheWrite: 300,
      cacheWriteTtls: [{ ttl: '5m', tokens: 100 }, { ttl: '1h', tokens: 200 }],
      output: 0,
      reasoning: 0,
    }, 'p:m:-:-:text', card)
    // 100 × 1.25 + 200 × 2 = 525 micro-dollars per million tokens.
    expect(priced.list.micros).toBe(525)
  })

  it('composes batch, contract, and tenant multipliers in the fixed order', () => {
    const classes = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
    const priced = priceClasses(classes, sku, card, {
      serviceTier: 'batch',
      contractDiscount: 0.1,
      tenantDiscount: 0.2,
    })
    expect(priced.list.micros).toBe(10_000_000)          // 1M × $10
    expect(priced.effective.micros).toBe(4_500_000)      // × 0.5 × 0.9
    expect(priced.contract.micros).toBe(3_600_000)       // × 0.8
  })

  it('refuses to bill an estimate (AP3)', () => {
    const classes = { input: 10, cacheRead: 0, cacheWrite: 0, output: 2, reasoning: 0 }
    expect(() => priceBillable(classes, true, sku, card)).toThrow(/not billable/)
    expect(priceBillable(classes, false, sku, card).list.micros).toBeGreaterThan(0)
  })
})

describe('the append-only ledger', () => {
  const directories: string[] = []
  afterEach(async () => {
    while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
  })

  async function directory(): Promise<string> {
    const created = await mkdtemp(join(tmpdir(), 'aifudogs-ledger-'))
    directories.push(created)
    return created
  }

  it('appends a duplicate request id as two rows, never an update', async () => {
    const ledger = new JsonlLedger(join(await directory(), 'usage.jsonl'))
    await ledger.append(record('req-1'))
    await ledger.append(record('req-1', { model: 'second' }))
    expect(await ledger.count()).toBe(2)
    const rows: LedgerRecord[] = []
    for await (const row of ledger.readAll()) rows.push(row)
    expect(rows.map(row => row.model)).toEqual(['gpt-test', 'second'])
    await ledger.close()
  })

  it('rejects UPDATE and DELETE at the SQLite schema layer', async () => {
    const path = join(await directory(), 'usage.sqlite')
    const ledger = new SqliteLedger(path)
    await ledger.append(record('req-1'))
    await ledger.append(record('req-1'))
    expect(await ledger.count()).toBe(2)
    await ledger.close()

    const raw = new DatabaseSync(path)
    expect(() => raw.exec("UPDATE usage SET request_id = 'x'")).toThrow(/append-only/)
    expect(() => raw.exec('DELETE FROM usage')).toThrow(/append-only/)
    raw.close()
  })

  it('writes a batch atomically', async () => {
    const ledger = new SqliteLedger()
    await ledger.appendMany([record('a'), record('b'), record('c')])
    expect(await ledger.count()).toBe(3)
    await ledger.close()
  })
})

describe('the buffered writer', () => {
  it('does not block the caller on a slow ledger', async () => {
    let calls = 0
    const slow: UsageLedger = {
      async append() { throw new Error('unused') },
      async appendMany(records) {
        calls++
        await new Promise(resolve => setTimeout(resolve, 60))
        void records
      },
      async count() { return 0 },
      async *readAll() { /* empty */ },
      async close() { /* nothing */ },
    }
    const writer = new LedgerWriter(slow, { flushIntervalMs: 5 })
    const start = performance.now()
    for (let index = 0; index < 100; index++) writer.record(record(`req-${index}`))
    const elapsed = performance.now() - start
    expect(elapsed).toBeLessThan(20)
    expect(writer.buffered).toBe(100)
    await writer.flush()
    expect(calls).toBeGreaterThan(0)
    expect(writer.buffered).toBe(0)
    await writer.close()
  })

  it('retries a failed batch instead of dropping the spend record', async () => {
    const errors: unknown[] = []
    let attempts = 0
    const flaky: UsageLedger = {
      async append() { /* unused */ },
      async appendMany() {
        attempts++
        if (attempts === 1) throw new Error('disk full')
      },
      async count() { return 0 },
      async *readAll() { /* empty */ },
      async close() { /* nothing */ },
    }
    const writer = new LedgerWriter(flaky, {
      flushIntervalMs: 5,
      retryDelayMs: 1,
      onError: error => errors.push(error),
    })
    writer.record(record('req-1'))
    await writer.flush()
    expect(errors).toHaveLength(1)
    // The failed batch stayed queued; a second drain writes it.
    expect(writer.buffered).toBe(1)
    await writer.flush()
    expect(writer.buffered).toBe(0)
    expect(attempts).toBe(2)
    await writer.close()
  })
})

describe('the money unit', () => {
  it('keeps every amount integral', () => {
    expect(money(1_500_000).micros).toBe(1_500_000)
    expect(formatMoney(money(1_500_000))).toBe('$1.500000')
  })
})
