// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest'
import { AuditChain, AuditExporter, AuditExportError, MemorySink } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** wiring: the cursor moves only after the destination accepted a batch. */

/** A chain with `count` records. */
function chainWith(count: number): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (let index = 0; index < count; index++) chain.append(event({ action: `action-${String(index)}` }))
  return chain
}

describe('the incremental exporter', () => {
  it('sends nothing until a batch has accumulated, then sends exactly once', async () => {
    const chain = chainWith(2)
    const sink = new MemorySink()
    const exporter = new AuditExporter({ chain, sink, batchSize: 3 })

    // Two records are below the batch size.
    expect(await exporter.record()).toBe(0)
    expect(exporter.pending).toBe(2)

    chain.append(event({ action: 'three' }))
    expect(await exporter.record()).toBe(3)
    expect(sink.batches.map(batch => batch.map(record => record.seq))).toEqual([[1, 2, 3]])
    expect(exporter.pending).toBe(0)

    // One more: still under the batch size.
    chain.append(event({ action: 'four' }))
    expect(await exporter.record()).toBe(0)
    expect(sink.batches).toHaveLength(1)
  })

  it('flushes everything in order, in batches', async () => {
    const chain = chainWith(5)
    const sink = new MemorySink()
    const exporter = new AuditExporter({ chain, sink, batchSize: 2 })

    expect(await exporter.flush()).toBe(5)
    expect(sink.batches.map(batch => batch.map(record => record.seq))).toEqual([[1, 2], [3, 4], [5]])
    expect(await exporter.flush()).toBe(0)
    expect(exporter.exported).toBe(5)
  })

  it('keeps the cursor where it was when a batch is rejected, so the retry resends it', async () => {
    const chain = chainWith(3)
    const batches: number[][] = []
    let fail = true
    const sink = {
      write: (records: readonly { seq: number }[]) => {
        if (fail) return Promise.reject(new AuditExportError('the SIEM is down', 503))
        batches.push(records.map(record => record.seq))
        return Promise.resolve()
      },
    }
    const exporter = new AuditExporter({ chain, sink, batchSize: 2 })

    await expect(exporter.flush()).rejects.toBeInstanceOf(AuditExportError)
    expect(exporter.exported).toBe(0)

    fail = false
    expect(await exporter.flush()).toBe(3)
    expect(batches).toEqual([[1, 2], [3]])
  })

  it('publishes a checkpoint before exporting (D58)', async () => {
    const chain = chainWith(1)
    const sink = new MemorySink()
    const order: string[] = []
    const exporter = new AuditExporter({
      chain,
      sink,
      beforeFlush: async () => {
        order.push('anchor')
      },
    })
    await exporter.flush()
    order.push('shipped')
    expect(order).toEqual(['anchor', 'shipped'])
  })

  it('does not anchor when there is nothing to ship', async () => {
    const beforeFlush = vi.fn()
    const exporter = new AuditExporter({ chain: chainWith(0), sink: new MemorySink(), beforeFlush: async () => beforeFlush() })
    expect(await exporter.flush()).toBe(0)
    expect(beforeFlush).not.toHaveBeenCalled()
  })

  it('flushes on the interval, reports a failure, and stops cleanly', async () => {
    const chain = chainWith(2)
    const sink = new MemorySink()
    const errors: unknown[] = []
    const exporter = new AuditExporter({
      chain,
      sink,
      intervalMs: 10,
      onError: error => errors.push(error),
    })
    exporter.start()
    const deadline = Date.now() + 2_000
    while (sink.batches.length === 0 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(sink.delivered.map(record => record.seq)).toEqual([1, 2])

    await exporter.stop()
    // stop() flushes what is left; nothing is left.
    expect(await exporter.stop()).toBe(0)

    // A failing interval flush is reported, not thrown into the void.
    const broken = new AuditExporter({
      chain: chainWith(1),
      sink: { write: () => Promise.reject(new AuditExportError('down', 500)) },
      intervalMs: 10,
      onError: error => errors.push(error),
    })
    broken.start()
    const errorDeadline = Date.now() + 2_000
    while (errors.length === 0 && Date.now() < errorDeadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(errors).toHaveLength(1)
    await broken.stop().catch(() => undefined)
  })

  it('rejects a non-positive batch size', () => {
    expect(() => new AuditExporter({ chain: chainWith(1), sink: new MemorySink(), batchSize: 0 })).toThrow(/batchSize/)
  })
})
