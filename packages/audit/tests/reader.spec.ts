// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AuditChain } from '../src/chain.ts'
import type { AuditRecord } from '../src/chain.ts'
import { toNdjson } from '../src/export.ts'
import { AuditLogReader, listSegments } from '../src/reader.ts'
import { event } from './helpers.ts'

/** A seq-ordered streaming view over the legacy file plus rotated segments. */

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** A chain whose records advance one second per append from `startAt`. */
function chainFrom(count: number, startAt: string, firstSeq = 1): AuditRecord[] {
  let tick = 0
  const clock = () => new Date(Date.parse(startAt) + tick++ * 1000)
  // Build a fresh chain per segment; overwrite seq so the fixture is a single
  // logical ledger spread across files. Hashes are not verified by the reader.
  const chain = new AuditChain({ clock })
  const records: AuditRecord[] = []
  for (let index = 0; index < count; index++) {
    const record = chain.append(event({ action: `action-${String(firstSeq + index)}` }))
    records.push({ ...record, seq: firstSeq + index })
  }
  return records
}

/** A directory with the legacy file and three rotated segments. */
async function fixture(): Promise<{ dir: string; reader: AuditLogReader; all: AuditRecord[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'aifudogs-audit-reader-'))
  directories.push(dir)
  const legacy = chainFrom(2, '2026-11-11T00:00:00.000Z')
  const first = chainFrom(2, '2026-11-18T00:00:00.000Z', 3)
  const second = chainFrom(2, '2026-11-25T00:00:00.000Z', 5)
  // seq 6 was written late: its wall-clock `at` precedes seq 5's.
  second[1] = { ...second[1]!, at: '2026-11-24T23:59:59.000Z' }
  const third = chainFrom(2, '2026-11-26T00:00:00.000Z', 7)

  await writeFile(join(dir, 'audit.jsonl'), toNdjson(legacy))
  await writeFile(join(dir, 'audit.2026-11-18.000.jsonl'), toNdjson(first))
  await writeFile(join(dir, 'audit.2026-11-25.000.jsonl'), toNdjson(second))
  await writeFile(join(dir, 'audit.2026-11-25.001.jsonl'), toNdjson(third))
  await writeFile(join(dir, 'unrelated.jsonl'), 'not audit data\n')

  return { dir, reader: new AuditLogReader(join(dir, 'audit.jsonl')), all: [...legacy, ...first, ...second, ...third] }
}

async function seqs(records: AsyncIterable<AuditRecord>): Promise<number[]> {
  const result: number[] = []
  for await (const record of records) result.push(record.seq)
  return result
}

describe('the rotating ledger reader', () => {
  it('enumerates segments in seq order, legacy first, ignoring unrelated files', async () => {
    const { reader } = await fixture()
    expect((await reader.list()).map(segment => segment.name)).toEqual([
      'audit.jsonl',
      'audit.2026-11-18.000.jsonl',
      'audit.2026-11-25.000.jsonl',
      'audit.2026-11-25.001.jsonl',
    ])
    expect(await listSegments(reader.dir, 'audit')).toHaveLength(4)
  })

  it('reads the head from the tail without materialising the file', async () => {
    const { reader, all } = await fixture()
    expect(await reader.lastHead()).toEqual({ seq: 8, hash: all[7]!.hash })
    expect(await reader.earliestSeq()).toBe(1)
  })

  it('streams every record in ledger order', async () => {
    const { reader } = await fixture()
    expect(await seqs(reader.streamAll())).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  it('selects a window by file + seq, skipping earlier files entirely', async () => {
    const { reader, dir } = await fixture()
    // A torn trailing line in the legacy file must never be parsed: a seq-based
    // skip avoids the file, while a naive whole-log scan would throw.
    await writeFile(join(dir, 'audit.jsonl'), `${toNdjson(chainFrom(2, '2026-11-11T00:00:00.000Z'))}this line is torn\n`)
    expect(await seqs(reader.tailFrom(5))).toEqual([5, 6, 7, 8])
    expect(await seqs(reader.window(3, 6))).toEqual([3, 4, 5, 6])
    expect(await seqs(reader.tailFrom(9))).toEqual([])
  })

  it('does not cut the window by timestamp when `at` is out of order', async () => {
    const { reader } = await fixture()
    // seq 6 carries an `at` earlier than seq 5. Both are still in seq order.
    expect(await seqs(reader.window(6, 7))).toEqual([6, 7])
    const all: AuditRecord[] = []
    for await (const record of reader.streamAll()) all.push(record)
    expect(all.find(record => record.seq === 6)?.at).toBe('2026-11-24T23:59:59.000Z')
  })

  it('reports the new earliest seq after older segments are retired', async () => {
    const { reader, dir } = await fixture()
    await rm(join(dir, 'audit.jsonl'))
    expect(await reader.earliestSeq()).toBe(3)
    expect(await reader.lastHead()).not.toBeNull()
    expect(await seqs(reader.streamAll())).toEqual([3, 4, 5, 6, 7, 8])
  })

  it('never reads a whole segment into memory when streaming', async () => {
    const { reader, dir } = await fixture()
    const file = join(dir, 'audit.2026-11-18.000.jsonl')
    const original = await readFile(file, 'utf8')
    // Appending a malformed line after the last record leaves `lastHead` and a
    // window past that file working; only a full read would try to parse it.
    await writeFile(file, `${original}not a record\n`)
    expect(await reader.lastHead()).not.toBeNull()
    expect(await seqs(reader.tailFrom(7))).toEqual([7, 8])
  })
})
