// SPDX-License-Identifier: Apache-2.0
/**
 * Streaming reader for the rotating audit ledger.
 *
 * The ledger's order is the order of its filenames: the legacy single
 * `audit.jsonl` is the oldest segment, then `audit.<period>.<nnn>.jsonl` sorted
 * lexicographically. Segment selection is by **file + `seq`**, never by
 * timestamp: `at` is wall-clock at append and concurrent requests wrote it out
 * of order (the original `sequence-gap` incident), so a timestamp cut can land
 * in the middle of the hash chain.
 *
 * Nothing here reads a whole file into memory. `streamAll`, `tailFrom` and
 * `window` are line streams; `lastHead` and `earliestSeq` do a bounded tail or
 * head read (one window, not the file). This is what makes startup memory
 * independent of total history.
 */

import { createReadStream } from 'node:fs'
import { open, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseRecord } from './chain.ts'
import type { AuditRecord, ChainHead } from './chain.ts'
import { parseSegmentName } from './rotation.ts'

/** The bounded window used for head/tail probes. One audit line is far smaller. */
const PROBE_BYTES = 1 << 20

/** One segment on disk, in the order it belongs to the chain. */
export interface AuditSegment {
  /** The filename. */
  readonly name: string
  /** The absolute path. */
  readonly path: string
  /** Whether this is the pre-rotation `audit.jsonl`. */
  readonly legacy: boolean
  /** The period label; `''` for the legacy segment. */
  readonly period: string
  /** The suffix within the period; `0` for the legacy segment. */
  readonly suffix: number
  /** The size in bytes, used by the rotating sink to resume a size trigger. */
  readonly size: number
}

/**
 * Enumerate the ledger segments in chain order.
 *
 * The legacy file sorts first; rotated files sort by their (zero-padded,
 * date-prefixed) names. Unrelated files in the directory are ignored.
 * @param dir - the directory holding the segments.
 * @param stem - the base name without `.jsonl`; defaults to `audit`.
 * @returns the segments, oldest first.
 */
export async function listSegments(dir: string, stem = 'audit'): Promise<AuditSegment[]> {
  const names = await readdir(dir)
  const found: Array<Pick<AuditSegment, 'name' | 'legacy' | 'period' | 'suffix'>> = []
  for (const name of names) {
    const parsed = parseSegmentName(name, stem)
    if (parsed === null) continue
    found.push({ name, legacy: parsed.period === '', period: parsed.period, suffix: parsed.suffix })
  }
  found.sort((left, right) => {
    if (left.legacy !== right.legacy) return left.legacy ? -1 : 1
    return left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  })

  const segments: AuditSegment[] = []
  for (const item of found) {
    const path = join(dir, item.name)
    const info = await stat(path)
    segments.push({ ...item, path, size: info.size })
  }
  return segments
}

/** Read either the first or the last `bytes` of a file, as lines. */
async function probe(path: string, bytes: number, fromEnd: boolean): Promise<string[]> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, bytes)
    const position = fromEnd ? size - length : 0
    const buffer = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead).toString('utf8').split('\n')
  } finally {
    await handle.close()
  }
}

/** Parse the newest complete record of a file, or `null` when it has none. */
async function lastRecord(path: string): Promise<AuditRecord | null> {
  const lines = await probe(path, PROBE_BYTES, true)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim()
    if (line === undefined || line.length === 0) continue
    // A torn trailing line (a crash mid-append) is not evidence; step back.
    try {
      return parseRecord(JSON.parse(line) as unknown)
    } catch {
      continue
    }
  }
  return null
}

/** Parse the oldest complete record of a file, or `null` when it has none. */
async function firstRecord(path: string): Promise<AuditRecord | null> {
  const lines = await probe(path, PROBE_BYTES, false)
  for (const line of lines) {
    const text = line.trim()
    if (text.length === 0) continue
    try {
      return parseRecord(JSON.parse(text) as unknown)
    } catch {
      continue
    }
  }
  return null
}

/** Stream one segment line by line. */
async function* streamRecords(path: string): AsyncIterable<AuditRecord> {
  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY })
  try {
    for await (const line of lines) {
      if (line.trim().length === 0) continue
      yield parseRecord(JSON.parse(line) as unknown)
    }
  } finally {
    lines.close()
    input.destroy()
  }
}

/** Options for {@link AuditLogReader}. */
export interface AuditLogReaderOptions {
  /** The configured `audit.path`; its directory and stem define the segments. */
  readonly path: string
  /** Override the stem derived from `path`. */
  readonly stem?: string
}

/**
 * A seq-ordered, streaming view of the rotating ledger.
 *
 * The segment list is refreshed for every operation, so a sink that swapped
 * files mid-process is visible without an explicit invalidation call.
 */
export class AuditLogReader {
  /** The configured path, resolved once. */
  readonly path: string
  /** The directory holding the segments. */
  readonly dir: string
  /** The base name without `.jsonl`. */
  readonly stem: string

  constructor(options: AuditLogReaderOptions | string) {
    const path = typeof options === 'string' ? options : options.path
    this.path = resolve(path)
    this.dir = dirname(this.path)
    const base = basename(this.path)
    const derived = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base
    this.stem = typeof options === 'string' ? derived : (options.stem ?? derived)
  }

  /** Re-enumerate the segments. */
  list(): Promise<AuditSegment[]> {
    return listSegments(this.dir, this.stem)
  }

  /**
   * The newest record's position, read from the last segment's tail.
   * @returns the head, or `null` when the ledger is empty.
   */
  async lastHead(): Promise<ChainHead | null> {
    const segments = await this.list()
    for (let index = segments.length - 1; index >= 0; index -= 1) {
      const segment = segments[index]
      if (segment === undefined) continue
      const record = await lastRecord(segment.path)
      if (record !== null) return { seq: record.seq, hash: record.hash }
    }
    return null
  }

  /**
   * The smallest `seq` still present on disk.
   * @returns the oldest record's seq, or `0` when the ledger is empty.
   */
  async earliestSeq(): Promise<number> {
    const segments = await this.list()
    for (const segment of segments) {
      const record = await firstRecord(segment.path)
      if (record !== null) return record.seq
    }
    return 0
  }

  /**
   * Stream records with `seq >= fromSeq`, optionally stopping at `toSeq`.
   *
   * Files whose last record is older than `fromSeq` are skipped with a bounded
   * tail probe instead of being scanned. `at` is never used to choose a file —
   * only the filename order and the record's `seq`.
   * @param fromSeq - the inclusive lower bound.
   * @param toSeq - the inclusive upper bound, when given.
   * @returns the matching records in ledger order.
   */
  window(fromSeq: number, toSeq?: number): AsyncIterable<AuditRecord> {
    return this.iterate(fromSeq, toSeq)
  }

  /**
   * Stream the tail beginning at `seq` (inclusive).
   * @param seq - the first seq to yield.
   * @returns the records in ledger order.
   */
  tailFrom(seq: number): AsyncIterable<AuditRecord> {
    return this.window(seq)
  }

  /** Stream every record in ledger order. */
  streamAll(): AsyncIterable<AuditRecord> {
    return this.window(1)
  }

  private async *iterate(fromSeq: number, toSeq?: number): AsyncIterable<AuditRecord> {
    const segments = await this.list()
    for (const segment of segments) {
      const last = await lastRecord(segment.path)
      if (last !== null && last.seq < fromSeq) continue
      for await (const record of streamRecords(segment.path)) {
        if (record.seq < fromSeq) continue
        if (toSeq !== undefined && record.seq > toSeq) return
        yield record
      }
    }
  }
}
