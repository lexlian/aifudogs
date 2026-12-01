// SPDX-License-Identifier: Apache-2.0
/**
 * SIEM export.
 *
 * The chain is the evidence; the exporter is how it reaches a SIEM. The seam
 * is deliberately one interface — {@link AuditSink} takes records in ledger
 * order and resolves when they are accepted. Two shapes ship here: the
 * vendor-neutral {@link NdjsonHttpSink} and the file-backed
 * {@link JsonlAuditSink}. The named SIEM drivers (Splunk HEC, Elasticsearch,
 * Loki, Kafka) are in `siem.ts`, behind the same interface.
 *
 * The neutral contract, for a receiver this repository does not ship a driver
 * for:
 *
 * ```
 * POST <endpoint>
 * Content-Type: application/x-ndjson
 * body: one canonical-JSON AuditRecord per line, ascending seq
 * 2xx = accepted; anything else = the batch failed and is retried upstream
 * ```
 *
 * The batch is re-sendable: NDJSON of the same records is byte-identical
 * because every line is canonical JSON.
 */

import { canonicalJson } from './canonical.ts'
import { parseRecord } from './chain.ts'
import { access, appendFile, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { listSegments } from './reader.ts'
import { LEGACY_SEGMENT, RotationPolicy } from './rotation.ts'
import type { SegmentId } from './rotation.ts'
import type { AuditRecord } from './chain.ts'

/** A destination that accepts audit records in ledger order. */
export interface AuditSink {
  /**
   * Deliver one batch.
   * @param records - the records, ascending `seq`.
   * @returns when the destination accepted the batch.
   */
  write(records: readonly AuditRecord[]): Promise<void>
  /**
   * Release the destination's resources.
   *
   * Optional, and deliberately not called by {@link exportToSink}: a batch
   * exporter may share a long-lived connection with the rest of the process,
   * so the composition root owns the lifecycle. A driver that opens one (the
   * Kafka producer) implements it.
   */
  close?(): Promise<void>
}

/**
 * Append records to a JSONL file.
 *
 * One NDJSON line per record, appended in `seq` order. The file is the
 * durable copy of the chain: `fromNdjson` reads it back and
 * {@link AuditChain.resume} continues from the last record, so a restart
 * neither rewrites nor renumbers history.
 */
export class JsonlAuditSink implements AuditSink {
  private readonly path: string
  /** Serializes appends so the file stays in `seq` order under concurrency. */
  private tail: Promise<void> = Promise.resolve()

  /**
   * @param path - the JSONL file to append to.
   */
  constructor(path: string) {
    this.path = path
  }

  /**
   * Append one batch.
   *
   * The chain assigns `seq` in the handler before this call, but two concurrent
   * requests can reach `appendFile` out of order; the durable file would then
   * hold a sequence gap and refuse to resume. Queueing each append behind the
   * previous one keeps the on-disk order identical to the call (and `seq`)
   * order. A failed append still releases the queue so later writes can retry.
   * @param records - the records, ascending `seq`.
   * @returns when this batch's append completed.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const appended = this.tail.then(() => appendFile(this.path, toNdjson(records)))
    this.tail = appended.catch(() => undefined)
    await appended
  }
}

/** The current size of a file, or `0` when it does not exist yet. */
async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

/** Options for {@link RotatingJsonlSink}. */
export interface RotatingJsonlSinkOptions {
  /** The configured `audit.path`; its directory and stem name the segments. */
  readonly path: string
  /** Days per period; `0` disables period rotation. Defaults to 7. */
  readonly rotationDays?: number
  /** Bytes per segment; `0` disables size rotation. Defaults to 256 MiB. */
  readonly rotationMaxBytes?: number
  /** The clock used for period decisions. Defaults to the wall clock. */
  readonly now?: () => Date
  /**
   * Called *inside* the append queue after a segment swap, before the first
   * append to the new segment. The composition root publishes the mandatory
   * `rotation` checkpoint here; D58 requires it to be ordered with the swap.
   */
  readonly onRotate?: () => Promise<void>
}

/**
 * Append records to period- and size-bounded JSONL segments.
 *
 * One queue serializes both the appends and the file swaps, so a concurrent
 * request can never land in the segment that was just retired — the failure
 * mode that produced the original on-disk `sequence-gap`. On restart the newest
 * dated segment is resumed (with its observed byte count), so size rotation
 * continues across process boundaries. The legacy `audit.jsonl` is never
 * rewritten; the reader keeps it as the oldest segment.
 */
export class RotatingJsonlSink implements AuditSink {
  private readonly policy: RotationPolicy
  private readonly now: () => Date
  private readonly onRotate: (() => Promise<void>) | undefined
  private tail: Promise<void> = Promise.resolve()
  private current: SegmentId | undefined
  private currentFile: string | undefined
  private currentBytes = 0
  private initialized = false

  constructor(options: RotatingJsonlSinkOptions) {
    this.policy = new RotationPolicy({
      path: options.path,
      ...(options.rotationDays === undefined ? {} : { rotationDays: options.rotationDays }),
      ...(options.rotationMaxBytes === undefined ? {} : { rotationMaxBytes: options.rotationMaxBytes }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.now = options.now ?? (() => new Date())
    this.onRotate = options.onRotate
  }

  /** The absolute path being appended to; available after the first write. */
  get activeFile(): string | undefined {
    return this.currentFile
  }

  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const appended = this.tail.then(() => this.append(records))
    this.tail = appended.catch(() => undefined)
    await appended
  }

  /** Resolve the first active segment from what is already on disk. */
  private async ensureActive(): Promise<void> {
    if (this.initialized) return
    this.initialized = true
    if (!this.policy.enabled) {
      this.current = LEGACY_SEGMENT
      this.currentFile = this.policy.path
      this.currentBytes = await fileSize(this.policy.path)
      return
    }
    const segments = await listSegments(this.policy.dir, this.policy.stem)
    const newest = segments.filter(segment => !segment.legacy).at(-1)
    if (newest !== undefined) {
      this.current = { period: newest.period, suffix: newest.suffix }
      this.currentFile = newest.path
      this.currentBytes = newest.size
    }
    // When only the legacy file exists, the first append starts a new dated
    // segment; the legacy file stays in place as the oldest, read-only segment.
  }

  /** Append one batch, swapping segment first when a trigger fires. */
  private async append(records: readonly AuditRecord[]): Promise<void> {
    await this.ensureActive()
    const text = toNdjson(records)
    const incoming = Buffer.byteLength(text, 'utf8')
    const at = records[0]?.at ?? this.now().toISOString()
    const decision = this.policy.choose(this.current, at, this.currentBytes, incoming)
    if (decision.rotated) {
      await this.onRotate?.()
      this.current = decision.segment
      this.currentFile = this.policy.file(decision.segment)
      this.currentBytes = 0
    } else if (this.currentFile === undefined) {
      // No dated segment existed yet: open the first one without treating it
      // as a rotation (there is no old file for a checkpoint to name).
      this.current = decision.segment
      this.currentFile = this.policy.file(decision.segment)
      this.currentBytes = 0
    }
    const file = this.currentFile
    if (file === undefined) throw new Error('the rotating audit sink has no active segment')
    await appendFile(file, text)
    this.currentBytes += incoming
  }
}

/** The minimal response shape an exporter needs; `fetch`'s `Response` fits. */
export interface FetchResponseLike {
  readonly ok: boolean
  readonly status: number
}

/** The minimal `fetch` shape the HTTP sink uses, so tests can inject one. */
export type FetchLike = (
  input: string,
  init: {
    readonly method: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
  },
) => Promise<FetchResponseLike>

/** Raised when a destination rejects a batch. */
export class AuditExportError extends Error {
  /** The HTTP status, when the destination answered. */
  readonly status: number | undefined

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'AuditExportError'
    this.status = status
  }
}

/**
 * Render one record as its canonical JSON line — the exact bytes the chain
 * hashed. This is the single record-level wire form shared by the NDJSON
 * exporter and every SIEM sink; callers that need the record as an object
 * parse this line rather than calling `JSON.stringify` on the record, whose
 * insertion order is not canonical.
 * @param record - the record.
 * @returns the canonical JSON text.
 */
export function recordLine(record: AuditRecord): string {
  return canonicalJson(record)
}

/**
 * Render records as NDJSON: one canonical-JSON record per line, newline
 * terminated. Empty input renders as the empty string.
 * @param records - the records.
 * @returns the NDJSON text.
 */
export function toNdjson(records: readonly AuditRecord[]): string {
  if (records.length === 0) return ''
  return `${records.map(record => recordLine(record)).join('\n')}\n`
}

/**
 * Parse NDJSON produced by {@link toNdjson} (or by an append-only ledger).
 * Blank lines are ignored; every other line must be a well-formed record.
 * @param text - the NDJSON text.
 * @returns the records, in file order.
 * @throws AuditRecordError - when a line is not a well-formed record.
 */
export function fromNdjson(text: string): AuditRecord[] {
  const records: AuditRecord[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    records.push(parseRecord(JSON.parse(line) as unknown))
  }
  return records
}

/**
 * Read an NDJSON ledger one record at a time.
 *
 * The verifier consumes this iterable directly, so a multi-GB trail is checked
 * without being materialised (D58). A malformed line throws
 * {@link AuditRecordError} — an unreadable record is not a record that passed.
 * A missing file is an empty ledger, not a failure: with a deferred writer
 * the first record may still be in memory while a reader verifies. A malformed
 * line is still an error — only the absence of the file is benign.
 * @param path - the ledger file.
 * @returns the records, in file order.
 */
export async function* streamNdjsonFile(path: string): AsyncIterable<AuditRecord> {
  try {
    await access(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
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

/** Options for {@link NdjsonHttpSink}. */
export interface NdjsonHttpSinkOptions {
  /** The receiver's URL. */
  readonly url: string
  /** Extra request headers, e.g. an authorisation token. */
  readonly headers?: Readonly<Record<string, string>>
  /** The fetch implementation. Defaults to the global. */
  readonly fetch?: FetchLike
}

/** An NDJSON-over-HTTP SIEM sink. */
export class NdjsonHttpSink implements AuditSink {
  private readonly url: string
  private readonly headers: Readonly<Record<string, string>>
  private readonly fetchImpl: FetchLike

  constructor(options: NdjsonHttpSinkOptions) {
    this.url = options.url
    this.headers = options.headers ?? {}
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  /**
   * POST one batch as NDJSON.
   * @param records - the records, ascending `seq`.
   * @returns when the receiver answered 2xx.
   * @throws AuditExportError - when it did not.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const response = await this.fetchImpl(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-ndjson', ...this.headers },
      body: toNdjson(records),
    })
    if (!response.ok) {
      throw new AuditExportError(`the audit exporter was rejected with HTTP ${response.status}`, response.status)
    }
  }
}

/** A sink that keeps what it received — for tests and for local dry runs. */
export class MemorySink implements AuditSink {
  /** The batches, in delivery order. */
  readonly batches: AuditRecord[][] = []

  /**
   * Record one batch.
   * @param records - the records.
   * @returns a resolved promise.
   */
  write(records: readonly AuditRecord[]): Promise<void> {
    this.batches.push([...records])
    return Promise.resolve()
  }

  /** Every record delivered, flattened in order. */
  get delivered(): readonly AuditRecord[] {
    return this.batches.flat()
  }
}

/** Options for {@link exportToSink}. */
export interface ExportOptions {
  /** Records per batch. Defaults to one batch for the whole input. */
  readonly batchSize?: number
}

/**
 * Deliver records to a sink in batches, in ledger order.
 * @param sink - the destination.
 * @param records - the records, ascending `seq`.
 * @param options - the batch size.
 * @returns how many records were delivered.
 * @throws RangeError - when the batch size is not a positive integer.
 */
export async function exportToSink(
  sink: AuditSink,
  records: readonly AuditRecord[],
  options: ExportOptions = {},
): Promise<number> {
  const batchSize = options.batchSize ?? records.length
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new RangeError(`the export batch size must be a positive integer, got ${String(batchSize)}`)
  }
  for (let start = 0; start < records.length; start += batchSize) {
    await sink.write(records.slice(start, start + batchSize))
  }
  return records.length
}
