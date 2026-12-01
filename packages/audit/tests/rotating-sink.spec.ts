// SPDX-License-Identifier: Apache-2.0
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AuditRecord } from '../src/chain.ts'
import { AuditChain } from '../src/chain.ts'
import { RotatingJsonlSink, fromNdjson } from '../src/export.ts'
import { AuditLogReader, listSegments } from '../src/reader.ts'
import { event } from './helpers.ts'

/** Appends stay in seq order across a file swap, including under concurrency. */

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** Records with explicitly chosen append timestamps. */
function chainWithDates(dates: readonly string[]): AuditRecord[] {
  let index = 0
  const chain = new AuditChain({ clock: () => new Date(dates[index++] ?? '2026-11-18T00:00:00.000Z') })
  return dates.map(() => chain.append(event()))
}

const NOV18 = ['2026-11-18T00:00:00.000Z', '2026-11-18T00:00:01.000Z', '2026-11-18T00:00:02.000Z', '2026-11-18T00:00:03.000Z']
const NOV25 = ['2026-11-25T00:00:00.000Z', '2026-11-25T00:00:01.000Z', '2026-11-25T00:00:02.000Z', '2026-11-25T00:00:03.000Z']

describe('RotatingJsonlSink', () => {
  it('swaps at a period boundary, publishing inside the queue before the new file exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-rotate-'))
    directories.push(dir)
    const path = join(dir, 'audit.jsonl')
    const records = chainWithDates([...NOV18, ...NOV25])
    const onRotate = vi.fn(async () => undefined)
    const nextFile = join(dir, 'audit.2026-11-25.000.jsonl')
    const ordered: boolean[] = []
    const sink = new RotatingJsonlSink({
      path,
      rotationDays: 1,
      rotationMaxBytes: 1_000_000,
      onRotate: async () => {
        ordered.push(!existsSync(nextFile))
        await onRotate()
      },
    })

    // All four first-period writes and all four second-period writes arrive at
    // once; the append queue must keep the on-disk seq order.
    await Promise.all(records.map(record => sink.write([record])))

    expect(onRotate).toHaveBeenCalledTimes(1)
    expect(ordered).toEqual([true])
    expect((await listSegments(dir, 'audit')).map(segment => segment.name)).toEqual([
      'audit.2026-11-18.000.jsonl',
      'audit.2026-11-25.000.jsonl',
    ])

    const first = fromNdjson(await readFile(join(dir, 'audit.2026-11-18.000.jsonl'), 'utf8'))
    const second = fromNdjson(await readFile(nextFile, 'utf8'))
    expect(first.map(record => record.seq)).toEqual([1, 2, 3, 4])
    expect(second.map(record => record.seq)).toEqual([5, 6, 7, 8])

    const reader = new AuditLogReader(path)
    const streamed: number[] = []
    for await (const record of reader.streamAll()) streamed.push(record.seq)
    expect(streamed).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('increments size suffixes and resumes the sequence after a restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-size-'))
    directories.push(dir)
    const path = join(dir, 'audit.jsonl')
    const records = chainWithDates([...NOV18, '2026-11-18T00:00:04.000Z'])
    const options = { path, rotationDays: 1, rotationMaxBytes: 1 }
    const firstRotate = vi.fn(async () => undefined)
    const first = new RotatingJsonlSink({ ...options, onRotate: firstRotate })

    await first.write([records[0]!])
    await first.write([records[1]!])
    await first.write([records[2]!])
    expect(firstRotate).toHaveBeenCalledTimes(2)
    expect((await listSegments(dir, 'audit')).map(segment => segment.name)).toEqual([
      'audit.2026-11-18.000.jsonl',
      'audit.2026-11-18.001.jsonl',
      'audit.2026-11-18.002.jsonl',
    ])

    const secondRotate = vi.fn(async () => undefined)
    const restarted = new RotatingJsonlSink({ ...options, onRotate: secondRotate })
    await restarted.write([records[3]!])
    expect(secondRotate).toHaveBeenCalledTimes(1)
    expect((await listSegments(dir, 'audit')).map(segment => segment.name)).toContain('audit.2026-11-18.003.jsonl')

    const reader = new AuditLogReader(path)
    const streamed: number[] = []
    for await (const record of reader.streamAll()) streamed.push(record.seq)
    expect(streamed).toEqual([1, 2, 3, 4])
  })

  it('writes to the configured path when rotation is disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-single-'))
    directories.push(dir)
    const path = join(dir, 'audit.jsonl')
    const records = chainWithDates(NOV18.slice(0, 3))
    const onRotate = vi.fn(async () => undefined)
    const sink = new RotatingJsonlSink({ path, rotationDays: 0, rotationMaxBytes: 0, onRotate })

    await Promise.all(records.map(record => sink.write([record])))

    expect(onRotate).not.toHaveBeenCalled()
    expect(sink.activeFile).toBe(path)
    expect(fromNdjson(await readFile(path, 'utf8')).map(record => record.seq)).toEqual([1, 2, 3])
    expect((await listSegments(dir, 'audit')).map(segment => segment.name)).toEqual(['audit.jsonl'])
  })
})
