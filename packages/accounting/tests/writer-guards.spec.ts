// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { LedgerWriter } from '@aifudogs/gateway-accounting'
import type { LedgerRecord, UsageLedger } from '@aifudogs/gateway-accounting'

/**
 * The buffered writer's backpressure and shutdown paths (D-BILL-8).
 *
 * A full buffer drops a row and says so; an in-flight drain is not duplicated;
 * rows that cannot be flushed at close are reported with their count, never
 * silently lost.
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

/** A ledger that accepts every batch. */
function accepting(appended: LedgerRecord[]): UsageLedger {
  return {
    async append(entry) { appended.push(entry) },
    async appendMany(entries) { appended.push(...entries) },
    async count() { return appended.length },
    async *readAll() { /* nothing */ },
    async close() { /* nothing */ },
  }
}

describe('the writer buffer limit', () => {
  it('refuses a row when the buffer is full and reports the drop', async () => {
    const errors: Array<{ error: unknown; dropped: number }> = []
    const appended: LedgerRecord[] = []
    const writer = new LedgerWriter(accepting(appended), {
      flushIntervalMs: 60_000,
      maxBuffered: 1,
      onError: (error, dropped) => errors.push({ error, dropped }),
    })
    expect(writer.record(record('first'))).toBe(true)
    expect(writer.record(record('second'))).toBe(false)
    expect(writer.buffered).toBe(1)
    expect(errors).toHaveLength(1)
    expect((errors[0]!.error as Error).message).toMatch(/buffer is full/)
    expect(errors[0]!.dropped).toBe(1)

    await writer.close()
    expect(appended.map(entry => entry.requestId)).toEqual(['first'])
  })

  it('applies the documented defaults when no options are given', async () => {
    const appended: LedgerRecord[] = []
    const writer = new LedgerWriter(accepting(appended))
    expect(writer.record(record('defaulted'))).toBe(true)
    await writer.flush()
    expect(writer.buffered).toBe(0)
    expect(appended.map(entry => entry.requestId)).toEqual(['defaulted'])
    await writer.close()
  })
})

describe('the writer drain', () => {
  it('waits for an in-flight flush instead of writing the same row twice', async () => {
    let release!: () => void
    let calls = 0
    const ledger: UsageLedger = {
      async append() { /* unused */ },
      async appendMany() {
        calls++
        await new Promise<void>((resolve) => { release = resolve })
      },
      async count() { return 0 },
      async *readAll() { /* nothing */ },
      async close() { /* nothing */ },
    }
    const writer = new LedgerWriter(ledger, { flushIntervalMs: 60_000 })
    writer.record(record('once'))
    const first = writer.flush()
    const second = writer.flush()
    release()
    await Promise.all([first, second])
    expect(calls).toBe(1)
    expect(writer.buffered).toBe(0)
    await writer.close()
  })

  it('reports the rows it could not flush at close', async () => {
    const errors: Array<{ error: unknown; dropped: number }> = []
    const ledger: UsageLedger = {
      async append() { /* unused */ },
      async appendMany() { throw new Error('disk gone') },
      async count() { return 0 },
      async *readAll() { /* nothing */ },
      async close() { /* nothing */ },
    }
    const writer = new LedgerWriter(ledger, {
      flushIntervalMs: 60_000,
      retryDelayMs: 1,
      onError: (error, dropped) => errors.push({ error, dropped }),
    })
    writer.record(record('stuck'))
    await writer.close()
    expect(errors.map(entry => (entry.error as Error).message)).toEqual([
      'disk gone',
      'ledger rows remain unflushed at close',
    ])
    expect(errors[1]!.dropped).toBe(1)
    expect(writer.buffered).toBe(1)
  })
})
