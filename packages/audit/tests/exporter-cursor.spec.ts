// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AuditRecord } from '../src/chain.ts'
import { AuditChain } from '../src/chain.ts'
import { MemorySink, RotatingJsonlSink, toNdjson } from '../src/export.ts'
import {
  AuditExportGapError,
  AuditExporter,
  AuditLogExportSource,
  InMemoryExportCursorStore,
  JsonFileExportCursorStore,
} from '../src/exporter.ts'
import { AuditLogReader } from '../src/reader.ts'
import { WindowedAuditStore } from '../src/query.ts'
import { event, fixedClock } from './helpers.ts'
import { writeFile } from 'node:fs/promises'

/** The export position is a durable seq, not an index into a memory window. */

const directories: string[] = []
afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** A chain with `count` records. */
function chainWith(count: number): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (let index = 0; index < count; index++) chain.append(event({ action: `action-${String(index)}` }))
  return chain
}

/** Records with explicit dates and a chosen first seq. */
function recordsFrom(dates: readonly string[], firstSeq: number): AuditRecord[] {
  let index = 0
  const chain = new AuditChain({ clock: () => new Date(dates[index++] ?? '2026-11-18T00:00:00.000Z') })
  return dates.map(() => {
    const record = chain.append(event())
    return { ...record, seq: firstSeq + chain.records().length - 1 }
  })
}

const NOV18 = ['2026-11-18T00:00:00.000Z', '2026-11-18T00:00:01.000Z', '2026-11-18T00:00:02.000Z']
const NOV25 = ['2026-11-25T00:00:00.000Z', '2026-11-25T00:00:01.000Z']

describe('the durable export cursor', () => {
  it('survives a restart and re-exports nothing already accepted', async () => {
    const store = new InMemoryExportCursorStore()
    const chain = chainWith(5)
    const firstSink = new MemorySink()
    const first = new AuditExporter({ chain, sink: firstSink, batchSize: 2, cursorStore: store })
    await first.init()

    expect(first.pending).toBe(5)
    expect(await first.flush()).toBe(5)
    expect(firstSink.delivered.map(record => record.seq)).toEqual([1, 2, 3, 4, 5])
    expect((await store.load()).seq).toBe(5)

    const secondSink = new MemorySink()
    const second = new AuditExporter({ chain, sink: secondSink, batchSize: 2, cursorStore: store })
    await second.init()
    expect(second.exported).toBe(5)
    expect(second.pending).toBe(0)
    expect(await second.flush()).toBe(0)
    expect(secondSink.batches).toHaveLength(0)

    chain.append(event({ action: 'six' }))
    chain.append(event({ action: 'seven' }))
    const thirdSink = new MemorySink()
    const third = new AuditExporter({ chain, sink: thirdSink, batchSize: 2, cursorStore: store })
    await third.init()
    expect(await third.flush()).toBe(2)
    expect(thirdSink.delivered.map(record => record.seq)).toEqual([6, 7])
    expect((await store.load()).seq).toBe(7)
  })

  it('reads seq > cursor from the window AND the rotated files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-export-'))
    directories.push(dir)
    const path = join(dir, 'audit.jsonl')
    const all = recordsFrom([...NOV18, ...NOV25], 1)
    const writer = new RotatingJsonlSink({ path, rotationDays: 1, rotationMaxBytes: 1_000_000 })
    for (const record of all) await writer.write([record])

    // Startup resumes only the durable tail, as a bounded start would.
    const tail = all.slice(-2)
    const chain = AuditChain.resume(tail)
    const window = new WindowedAuditStore({ queryWindowDays: 0, records: tail })
    const reader = new AuditLogReader(path)
    const source = new AuditLogExportSource({ reader, window })
    const store = new InMemoryExportCursorStore()
    const sink = new MemorySink()
    const exporter = new AuditExporter({ chain, source, sink, batchSize: 2, cursorStore: store })
    await exporter.init()

    expect(exporter.earliestRetainedSeq).toBe(1)
    expect(await exporter.flush()).toBe(5)
    expect(sink.delivered.map(record => record.seq)).toEqual([1, 2, 3, 4, 5])
    expect((await store.load()).seq).toBe(5)
    expect(await exporter.flush()).toBe(0)

    // Restart with the same durable position: nothing is re-sent.
    const restarted = new AuditExporter({ chain, source, sink: new MemorySink(), batchSize: 2, cursorStore: store })
    await restarted.init()
    expect(restarted.pending).toBe(0)
    expect(await restarted.flush()).toBe(0)
  })

  it('fails loudly when the cursor predates retained history', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-gap-'))
    directories.push(dir)
    const retained = recordsFrom(NOV25, 101) // whole older periods were retired
    await writeFile(join(dir, 'audit.2026-11-25.000.jsonl'), toNdjson(retained))

    const source = new AuditLogExportSource({ reader: new AuditLogReader(join(dir, 'audit.jsonl')) })
    const chain = AuditChain.resume(retained)
    const gap = new AuditExporter({
      chain,
      source,
      sink: new MemorySink(),
      cursorStore: new InMemoryExportCursorStore(50),
    })
    await expect(gap.init()).rejects.toBeInstanceOf(AuditExportGapError)
    await expect(gap.init()).rejects.toMatchObject({
      name: 'AuditExportGapError',
      cursor: 50,
      earliestRetainedSeq: 101,
    })
    // A cursor exactly one before the retained prefix is the valid boundary.
    const boundary = new AuditExporter({
      chain,
      source,
      sink: new MemorySink(),
      cursorStore: new InMemoryExportCursorStore(100),
    })
    await expect(boundary.init()).resolves.toBeUndefined()
    expect(boundary.exported).toBe(100)
    expect(boundary.pending).toBe(2)
  })

  it('persists the cursor only after a batch is accepted', async () => {
    const store = new InMemoryExportCursorStore()
    const chain = chainWith(3)
    let fail = true
    const sink = {
      write: (_records: readonly AuditRecord[]) => {
        if (fail) return Promise.reject(new Error('SIEM down'))
        return Promise.resolve()
      },
    }
    const exporter = new AuditExporter({ chain, sink, batchSize: 2, cursorStore: store })
    await expect(exporter.flush()).rejects.toThrow('SIEM down')
    expect((await store.load()).seq).toBe(0)
    expect(exporter.exported).toBe(0)

    fail = false
    expect(await exporter.flush()).toBe(3)
    expect((await store.load()).seq).toBe(3)
  })

  it('stores the position as JSON on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-cursor-'))
    directories.push(dir)
    const path = join(dir, 'nested', 'audit-export-cursor.json')
    const store = new JsonFileExportCursorStore(path)
    expect(await store.load()).toEqual({ seq: 0 })
    await store.save({ seq: 42 })
    expect(await store.load()).toEqual({ seq: 42 })
  })
})
