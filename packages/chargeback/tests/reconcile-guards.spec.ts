// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import { reconcileInvoice } from '../src/index.ts'

/**
 * Invoice reconciliation guards.
 *
 * The invoice is outside truth; a line the gateway cannot read, or a row it
 * cannot attribute, must be reported rather than folded into the drift.
 */

function record(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    requestId: 'req-1',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-10T00:00:00.000Z',
    completedAt: '2026-11-11T12:00:00.000Z',
    durationMs: 10,
    costMicros: 1_000,
    skuId: 'mock:mock-chat:-:-:text',
    attribution: { orgId: 'acme', path: 'acme/eng', keyId: 'key-1' },
    ...overrides,
  }
}

describe('the reconciliation guards', () => {
  it('refuses a negative or non-finite drift threshold', () => {
    expect(() => reconcileInvoice([], [], { period: '2026-11', threshold: -0.01 }))
      .toThrow(/non-negative/)
    expect(() => reconcileInvoice([], [], { period: '2026-11', threshold: Number.NaN }))
      .toThrow(/non-negative/)
  })

  it('refuses an invoice line that is not non-negative integer micros', () => {
    expect(() => reconcileInvoice([], [{ skuId: 's', costMicros: -1 }], { period: '2026-11' }))
      .toThrow(/not non-negative integer micros/)
    expect(() => reconcileInvoice([], [{ skuId: 's', costMicros: 1.5 }], { period: '2026-11' }))
      .toThrow(/not non-negative integer micros/)
  })

  it('files a row with no SKU under "unknown" and ignores an undated row', () => {
    const torn = { ...record({ requestId: 'torn' }), completedAt: undefined } as unknown as LedgerRecord
    const result = reconcileInvoice(
      [record({ skuId: undefined }), torn],
      [],
      { period: '2026-11' },
    )
    expect(result.skus).toEqual([
      { skuId: 'unknown', gatewayMicros: 1_000, invoiceMicros: 0, drift: 1, exceeds: true },
    ])
    expect(result.freeze).toBe(true)
  })

  it('reports zero drift when neither side priced anything', () => {
    const result = reconcileInvoice([record({ costMicros: 0 })], [], { period: '2026-11' })
    expect(result.skus[0]).toMatchObject({ gatewayMicros: 0, invoiceMicros: 0, drift: 0, exceeds: false })
    expect(result.drift).toBe(0)
    expect(result.exceeds).toBe(false)
    expect(result.freeze).toBe(false)
  })

  it('reports a full negative drift for an invoiced SKU the gateway never priced', () => {
    const result = reconcileInvoice([record()], [{ skuId: 'other', costMicros: 1_000 }], { period: '2026-11' })
    const other = result.skus.find(entry => entry.skuId === 'other')!
    expect(other).toMatchObject({ gatewayMicros: 0, invoiceMicros: 1_000, drift: -1, exceeds: true })
  })

  it('sums duplicate invoice lines for one SKU before comparing', () => {
    const result = reconcileInvoice(
      [record()],
      [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 500 }, { skuId: 'mock:mock-chat:-:-:text', costMicros: 500 }],
      { period: '2026-11' },
    )
    expect(result.skus[0]?.invoiceMicros).toBe(1_000)
    expect(result.drift).toBe(0)
    expect(result.freeze).toBe(false)
  })

  it('treats a drift exactly at the threshold as inside it', () => {
    const at = reconcileInvoice([record({ costMicros: 1_100 })], [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }], {
      period: '2026-11',
      threshold: 0.1,
    })
    expect(at.exceeds).toBe(false)
    const below = reconcileInvoice([record({ costMicros: 1_100 })], [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }], {
      period: '2026-11',
      threshold: 0.099,
    })
    expect(below.exceeds).toBe(true)
  })
})
