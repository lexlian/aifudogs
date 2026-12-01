// SPDX-License-Identifier: Apache-2.0
/**
 * Incremental SIEM export with a durable cursor (D62).
 *
 * {@link exportToSink} sends a given array; this is the cursor that decides
 * *which* records have not been sent yet. The rule is the one an auditor
 * needs: **the cursor moves only after the destination accepted the batch**,
 * so a failed or timed-out export retries the same records instead of losing
 * them. Records are canonical JSON, so a retry re-sends identical bytes.
 *
 * The cursor is a durable `seq` offset rather than an array index into the
 * in-memory chain. `pending = head.seq - cursor`, records are read with
 * `seq > cursor` from the online window **and** the rotated files, and the
 * position is persisted after each accepted batch. If the cursor points before
 * the earliest retained record, startup fails loudly instead of silently
 * skipping everything retention removed.
 */

import { exportToSink } from './export.ts'
import type { AuditSink } from './export.ts'
import type { AuditChain, AuditRecord, ChainHead } from './chain.ts'
import type { AuditLogReader } from './reader.ts'
import { canonicalJson } from './canonical.ts'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

/** The durable position: the `seq` of the last accepted record. */
export interface ExportCursor {
  /** The `seq` of the last exported record; `0` means nothing was exported. */
  readonly seq: number
}

/** Where the exporter's durable position lives. Injected by the composition root. */
export interface ExportCursorStore {
  /** Read the position; a fresh store returns `{ seq: 0 }`. */
  load(): Promise<ExportCursor>
  /** Persist the position after a batch was accepted. */
  save(cursor: ExportCursor): Promise<void>
}

/** A cursor store that lives as long as the process — for tests and single runs. */
export class InMemoryExportCursorStore implements ExportCursorStore {
  private cursor: ExportCursor

  constructor(seq = 0) {
    this.cursor = { seq }
  }

  async load(): Promise<ExportCursor> {
    return { ...this.cursor }
  }

  async save(cursor: ExportCursor): Promise<void> {
    this.cursor = { seq: cursor.seq }
  }
}

/** Options for {@link JsonFileExportCursorStore}. */
export interface JsonFileExportCursorStoreOptions {
  /** The JSON file holding `{"seq":N}`, e.g. `data/audit-export-cursor.json`. */
  readonly path: string
}

/**
 * A file-backed cursor. Writes go through a temporary file and a rename, so a
 * crash during a save leaves the previous position intact rather than a
 * half-written JSON file that would fail on the next start.
 */
export class JsonFileExportCursorStore implements ExportCursorStore {
  private readonly path: string

  constructor(options: JsonFileExportCursorStoreOptions | string) {
    this.path = resolve(typeof options === 'string' ? options : options.path)
  }

  async load(): Promise<ExportCursor> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { seq: 0 }
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      throw new Error(`the audit export cursor at ${this.path} is not valid JSON`)
    }
    const seq = (parsed as { readonly seq?: unknown } | null)?.seq
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new Error(`the audit export cursor at ${this.path} must hold a non-negative integer \`seq\``)
    }
    return { seq }
  }

  async save(cursor: ExportCursor): Promise<void> {
    if (!Number.isSafeInteger(cursor.seq) || cursor.seq < 0) {
      throw new RangeError(`an audit export cursor must be a non-negative integer, got ${String(cursor.seq)}`)
    }
    await mkdir(dirname(this.path), { recursive: true })
    const temporary = `${this.path}.${process.pid}.tmp`
    await writeFile(temporary, canonicalJson({ seq: cursor.seq }), 'utf8')
    await rename(temporary, this.path)
  }
}

/** Raised on startup when the cursor predates the retained history. */
export class AuditExportGapError extends Error {
  /** The durable position that was loaded. */
  readonly cursor: number
  /** The smallest `seq` still available to the exporter. */
  readonly earliestRetainedSeq: number

  constructor(cursor: number, earliestRetainedSeq: number) {
    super(
      `the audit export cursor is ${String(cursor)} but the earliest retained record is ${String(earliestRetainedSeq)}; ` +
        'exporting would silently skip retained history',
    )
    this.name = 'AuditExportGapError'
    this.cursor = cursor
    this.earliestRetainedSeq = earliestRetainedSeq
  }
}

/**
 * A source of records for a seq-based export.
 *
 * Implementations may combine the in-memory window with files on disk; the
 * only contract is ascending `seq` and a lower-bound read.
 */
export interface AuditExportSource {
  /** The current head, used for reporting; the chain remains authoritative for `pending`. */
  head(): Promise<ChainHead | null> | ChainHead | null
  /** Up to `limit` records with `seq > after`, in ascending order. */
  after(after: number, limit: number): Promise<readonly AuditRecord[]> | readonly AuditRecord[]
  /** The smallest `seq` the source can still supply; `0` when empty. */
  earliestSeq(): number | Promise<number>
}

/** The window shape {@link AuditLogExportSource} needs; `WindowedAuditStore` fits. */
export interface ExportWindow {
  /** The retained records, in ledger order. */
  records(): readonly AuditRecord[]
  /** The smallest retained seq. */
  readonly earliestSeq: number
}

/** A source over the unbounded in-memory chain — the legacy behaviour. */
export class ChainExportSource implements AuditExportSource {
  private readonly chain: AuditChain

  constructor(chain: AuditChain) {
    this.chain = chain
  }

  head(): ChainHead | null {
    return this.chain.head()
  }

  after(after: number, limit: number): readonly AuditRecord[] {
    const found: AuditRecord[] = []
    for (const record of this.chain.records()) {
      if (record.seq <= after) continue
      if (found.length >= limit) break
      found.push(record)
    }
    return found
  }

  earliestSeq(): number {
    return this.chain.records()[0]?.seq ?? 0
  }
}

/** Options for {@link AuditLogExportSource}. */
export interface AuditLogExportSourceOptions {
  /** The streaming reader over the rotated files. */
  readonly reader: AuditLogReader
  /** The online window, merged with the files so no retained record is missed. */
  readonly window?: ExportWindow
}

/**
 * A source that reads `seq > cursor` from both the online window and the
 * rotated files. Records are deduplicated by `seq`, because the window is a
 * subset of what the reader can stream.
 */
export class AuditLogExportSource implements AuditExportSource {
  private readonly reader: AuditLogReader
  private readonly window: ExportWindow | undefined

  constructor(options: AuditLogExportSourceOptions) {
    this.reader = options.reader
    this.window = options.window
  }

  head(): Promise<ChainHead | null> {
    return this.reader.lastHead()
  }

  async earliestSeq(): Promise<number> {
    const onDisk = await this.reader.earliestSeq()
    const inWindow = this.window?.earliestSeq ?? 0
    if (onDisk === 0) return inWindow
    if (inWindow === 0) return onDisk
    return Math.min(onDisk, inWindow)
  }

  async after(after: number, limit: number): Promise<readonly AuditRecord[]> {
    // Both sources are individually ascending, but the window holds the *newest*
    // records while the files hold the older ones. Taking the window first and
    // stopping would skip the entire retained prefix, so take up to `limit`
    // from each, dedupe by seq, and return the globally smallest `limit`.
    const found = new Map<number, AuditRecord>()
    let fromWindow = 0
    for (const record of this.window?.records() ?? []) {
      if (record.seq <= after || found.has(record.seq)) continue
      found.set(record.seq, record)
      if (++fromWindow >= limit) break
    }
    let fromDisk = 0
    for await (const record of this.reader.tailFrom(after + 1)) {
      if (record.seq <= after || found.has(record.seq)) continue
      found.set(record.seq, record)
      if (++fromDisk >= limit) break
    }
    return [...found.values()].sort((left, right) => left.seq - right.seq).slice(0, limit)
  }
}

/** The options {@link AuditExporter} takes. */
export interface AuditExporterOptions {
  /** The chain; its head makes `pending` available synchronously. */
  readonly chain: AuditChain
  /** The destination. */
  readonly sink: AuditSink
  /** Where records come from; defaults to a view over `chain`. */
  readonly source?: AuditExportSource
  /** The durable cursor; defaults to in-memory (process lifetime). */
  readonly cursorStore?: ExportCursorStore
  /** Records per request; defaults to 200. */
  readonly batchSize?: number
  /** How often to flush unattended, in milliseconds; `0` disables it. */
  readonly intervalMs?: number
  /**
   * Called before each flush — the composition root publishes a checkpoint
   * here, because D58 makes publication before an export mandatory.
   */
  readonly beforeFlush?: () => Promise<void>
  /** Where a background flush's failure is reported. */
  readonly onError?: (error: unknown) => void
  /** The timer source; injected by tests. */
  readonly setInterval?: (handler: () => void, ms: number) => unknown
  /** The timer canceller; injected by tests. */
  readonly clearInterval?: (handle: unknown) => void
}

/** The default batch size. */
export const DEFAULT_EXPORT_BATCH_SIZE = 200

/**
 * Ship unexported records to one sink.
 *
 * Single-flight: a background flush and a drain-time flush never interleave,
 * so a record cannot be sent twice by two flushes that both read the same
 * cursor. The durable position is loaded on the first use (or explicitly with
 * {@link AuditExporter.init}) and saved after each accepted batch.
 */
export class AuditExporter {
  private readonly options: AuditExporterOptions
  private readonly batchSize: number
  private readonly source: AuditExportSource
  private readonly cursorStore: ExportCursorStore
  private cursor = 0
  private earliest = 0
  private initialized = false
  private queue: Promise<unknown> = Promise.resolve()
  private timer: unknown

  constructor(options: AuditExporterOptions) {
    this.options = options
    this.batchSize = options.batchSize ?? DEFAULT_EXPORT_BATCH_SIZE
    if (!Number.isSafeInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error('audit.export.batchSize must be a positive integer')
    }
    this.source = options.source ?? new ChainExportSource(options.chain)
    this.cursorStore = options.cursorStore ?? new InMemoryExportCursorStore()
  }

  /**
   * Load the durable cursor and check the retention boundary.
   *
   * The composition root calls this at startup so a gap fails before the
   * gateway serves requests. It is idempotent and runs inside the flush queue.
   */
  async init(): Promise<void> {
    await this.run(async () => {
      await this.ensureInitialized()
    })
  }

  /** The `seq` of the last accepted record. */
  get exported(): number {
    return this.cursor
  }

  /** The smallest `seq` on disk or in the window at startup; `0` before init. */
  get earliestRetainedSeq(): number {
    return this.earliest
  }

  /** How many records are waiting: the head's `seq` minus the durable cursor. */
  get pending(): number {
    return Math.max(0, (this.options.chain.head()?.seq ?? 0) - this.cursor)
  }

  /** Serialize flushes. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Load the cursor once, failing loudly before a retention gap. */
  private async ensureInitialized(): Promise<void> {
    if (this.initialized) return
    const loaded = await this.cursorStore.load()
    if (!Number.isSafeInteger(loaded.seq) || loaded.seq < 0) {
      throw new Error(`the audit export cursor must be a non-negative integer, got ${String(loaded.seq)}`)
    }
    const earliest = await this.source.earliestSeq()
    if (loaded.seq < earliest - 1) throw new AuditExportGapError(loaded.seq, earliest)
    this.cursor = loaded.seq
    this.earliest = earliest
    this.initialized = true
  }

  /**
   * Flush when a batch has accumulated.
   *
   * Called from the audit phase, after the record is appended. It does nothing
   * until `batchSize` records are pending, so the per-request cost is a length
   * check.
   * @returns how many records were sent.
   */
  async record(): Promise<number> {
    if (this.pending < this.batchSize) return 0
    return this.flush()
  }

  /**
   * Send everything unexported, in order.
   *
   * The cursor advances after each accepted batch and is persisted before the
   * next one is read. When a batch is rejected the error propagates and the
   * cursor stays where it was, so the next flush retries exactly those records
   * (a lost export must be visible, not silently skipped).
   * @returns how many records were sent.
   */
  async flush(): Promise<number> {
    return this.run(async () => {
      await this.ensureInitialized()
      const headSeq = this.options.chain.head()?.seq ?? 0
      if (this.cursor >= headSeq) return 0
      await this.options.beforeFlush?.()
      let sent = 0
      let after = this.cursor
      while (after < headSeq) {
        const batch = (await this.source.after(after, this.batchSize)).filter(record => record.seq <= headSeq)
        if (batch.length === 0) break
        await exportToSink(this.options.sink, batch)
        const last = batch[batch.length - 1]
        if (last === undefined || last.seq <= after) break
        after = last.seq
        await this.cursorStore.save({ seq: after })
        this.cursor = after
        sent += batch.length
      }
      return sent
    })
  }

  /** Arm the interval flush, when one is configured. */
  start(): void {
    const interval = this.options.intervalMs ?? 0
    if (interval <= 0 || this.timer !== undefined) return
    const arm = this.options.setInterval ?? ((handler: () => void, ms: number) => setInterval(handler, ms))
    const handle = arm(() => {
      void this.flush().catch((error: unknown) => {
        this.options.onError?.(error)
      })
    }, interval)
    // A pending export must not keep the process alive.
    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref(): void }).unref()
    }
    this.timer = handle
  }

  /**
   * Stop the interval flush, then send what is left.
   *
   * The drain and close paths call this; a failed final flush still propagates,
   * because a shutdown that drops evidence is not a clean shutdown.
   * @returns how many records were sent.
   */
  async stop(): Promise<number> {
    if (this.timer !== undefined) {
      const cancel = this.options.clearInterval ?? ((handle: unknown) => clearInterval(handle as NodeJS.Timeout))
      cancel(this.timer)
      this.timer = undefined
    }
    return this.flush()
  }
}
