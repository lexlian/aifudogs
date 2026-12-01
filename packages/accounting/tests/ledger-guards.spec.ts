// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  JsonlLedger,
  SqliteLedger,
  assertLedgerRecord,
} from '@aifudogs/gateway-accounting'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

/**
 * The ledger's failure modes.
 *
 * A missing file is an empty ledger; a torn tail is a crash; anything else —
 * a malformed row in the middle, an unreadable path, a half-written batch — is
 * corruption and must fail loudly rather than be read as billing truth.
 */

function record(requestId: string): LedgerRecord {
  return {
    requestId,
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-11T00:00:00.000Z',
    completedAt: '2026-11-11T00:00:01.000Z',
    durationMs: 1_000,
    costMicros: 1,
    attribution: { orgId: 'acme' },
  }
}

async function directory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'aifudogs-ledger-guards-'))
}

describe('the JSONL reader failures', () => {
  it('treats a missing file as an empty ledger', async () => {
    const ledger = new JsonlLedger(join(await directory(), 'never-written.jsonl'))
    await expect(ledger.count()).resolves.toBe(0)
  })

  it('reports a read error that is not a missing file', async () => {
    const ledger = new JsonlLedger(await directory())
    const error = await ledger.count().catch((caught: unknown) => caught as NodeJS.ErrnoException)
    expect((error as NodeJS.ErrnoException).code).toBe('EISDIR')
  })

  it('fails on a malformed line before the final one instead of skipping it', async () => {
    const path = join(await directory(), 'usage.jsonl')
    await writeFile(path, `garbage\n${JSON.stringify(record('ok'))}\n`)
    const ledger = new JsonlLedger(path)
    await expect(ledger.count()).rejects.toBeInstanceOf(SyntaxError)
  })
})

describe('the SQLite batch atomicity', () => {
  it('rolls back a batch when one row cannot be stored', async () => {
    const ledger = new SqliteLedger()
    const broken = { ...record('broken'), requestId: null } as unknown as LedgerRecord
    await expect(ledger.appendMany([record('ok'), broken])).rejects.toThrow()
    await expect(ledger.count()).resolves.toBe(0)
    await ledger.close()
  })
})

describe('the ledger record guard', () => {
  it('refuses a value that is not an object', () => {
    expect(() => assertLedgerRecord(null)).toThrow(/must be an object/)
    expect(() => assertLedgerRecord('row')).toThrow(/must be an object/)
    expect(() => assertLedgerRecord(42)).toThrow(/must be an object/)
  })

  it('refuses a missing or empty request id', () => {
    expect(() => assertLedgerRecord({})).toThrow(/needs a request id/)
    expect(() => assertLedgerRecord({ requestId: '' })).toThrow(/needs a request id/)
    expect(() => assertLedgerRecord([])).toThrow(/needs a request id/)
  })

  it('refuses a row without usage', () => {
    expect(() => assertLedgerRecord({ requestId: 'r' })).toThrow(/has no usage/)
    expect(() => assertLedgerRecord({ requestId: 'r', usage: null })).toThrow(/has no usage/)
  })

  it('refuses malformed usage counts', () => {
    expect(() => assertLedgerRecord({ requestId: 'r', usage: { inputTokens: 1 } }))
      .toThrow(/malformed usage/)
    expect(() => assertLedgerRecord({ requestId: 'r', usage: { inputTokens: '1', outputTokens: 2 } }))
      .toThrow(/malformed usage/)
  })

  it('accepts a complete row', () => {
    expect(() => assertLedgerRecord(record('ok'))).not.toThrow()
  })
})
