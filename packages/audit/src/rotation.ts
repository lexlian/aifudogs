// SPDX-License-Identifier: Apache-2.0
/**
 * Segment rotation for the durable audit ledger.
 *
 * A single `audit.jsonl` grew to ~480 MB under sustained load, so startup had
 * to materialise the whole file. This module supplies the *naming and the
 * decision* for splitting that stream into bounded segments without rewriting
 * history:
 *
 * ```
 * audit.jsonl                  <- the pre-rotation single file (oldest segment)
 * audit.2026-11-18.000.jsonl   <- one period, first segment
 * audit.2026-11-18.001.jsonl   <- the same period, size-triggered successor
 * audit.2026-11-25.000.jsonl   <- next period
 * ```
 *
 * The date is the UTC day the period starts on and the suffix is zero-padded,
 * so sorting the filenames lexicographically gives exactly the ledger's `seq`
 * order. The suffix is deliberately capped at three digits: a fourth digit
 * would sort *before* `999` and make the order ambiguous. A deployment that
 * reaches 1,000 size switches inside one period must shorten the period rather
 * than silently lose ordering.
 *
 * This module is pure: it decides names, it does not touch the filesystem.
 * {@link RotatingJsonlSink} (in `export.ts`) owns the serialized swap.
 */

import { basename, dirname, join, resolve } from 'node:path'

/** Default period length. */
export const DEFAULT_ROTATION_DAYS = 7

/** Default size trigger: 256 MiB. */
export const DEFAULT_ROTATION_MAX_BYTES = 256 * 1024 * 1024

/** The largest representable suffix (three zero-padded digits). */
export const MAX_SEGMENT_SUFFIX = 999

const DAY_MS = 86_400_000

/** A segment's stable identity. An empty `period` names the legacy single file. */
export interface SegmentId {
  /** The UTC date the period starts on, or `''` for the legacy file. */
  readonly period: string
  /** The zero-based, lexicographically ordered successor within the period. */
  readonly suffix: number
}

/** The identity of the pre-rotation `audit.jsonl`. */
export const LEGACY_SEGMENT: SegmentId = { period: '', suffix: 0 }

/** The outcome of a rotation decision. */
export interface RotateDecision {
  /** The segment an append must go to. */
  readonly segment: SegmentId
  /** True when the segment differs from the current one. */
  readonly rotated: boolean
}

/** Options for {@link RotationPolicy}. */
export interface RotationOptions {
  /** The configured `audit.path`, e.g. `data/audit.jsonl`. */
  readonly path: string
  /** Days per period; `0` disables period rotation. Defaults to 7. */
  readonly rotationDays?: number
  /** Bytes per segment; `0` disables size rotation. Defaults to 256 MiB. */
  readonly rotationMaxBytes?: number
  /** The clock used to derive the current period. Defaults to the wall clock. */
  readonly now?: () => Date
}

/**
 * The UTC date of the period a record belongs to.
 *
 * With `days = 1` this is simply the record's UTC day. Longer periods are
 * anchored at the Unix epoch, so the label is the first day of the bucket and
 * stays stable for every record in it.
 * @param at - an ISO timestamp or a Date.
 * @param days - the period length in days; must be a positive integer.
 * @returns the `YYYY-MM-DD` label.
 */
export function periodOf(at: string | Date, days = 1): string {
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new RangeError(`a rotation period must be a positive integer number of days, got ${String(days)}`)
  }
  const millis = at instanceof Date ? at.getTime() : Date.parse(at)
  if (!Number.isFinite(millis)) throw new RangeError(`a rotation period needs a valid timestamp, got ${String(at)}`)
  const bucket = Math.floor(Math.floor(millis / DAY_MS) / days)
  return new Date(bucket * days * DAY_MS).toISOString().slice(0, 10)
}

/**
 * Render a segment's filename.
 * @param stem - the base name without `.jsonl`, e.g. `audit`.
 * @param segment - the segment identity.
 * @returns `audit.jsonl` for the legacy segment, otherwise the dated name.
 */
export function segmentName(stem: string, segment: SegmentId): string {
  if (segment.period === '') return `${stem}.jsonl`
  if (!Number.isSafeInteger(segment.suffix) || segment.suffix < 0 || segment.suffix > MAX_SEGMENT_SUFFIX) {
    throw new RangeError(`a rotation suffix must be between 0 and ${MAX_SEGMENT_SUFFIX}, got ${String(segment.suffix)}`)
  }
  return `${stem}.${segment.period}.${String(segment.suffix).padStart(3, '0')}.jsonl`
}

/**
 * Parse a filename produced by {@link segmentName}.
 * @param name - the filename, not a full path.
 * @param stem - the base name without `.jsonl`.
 * @returns the identity, or `null` for an unrelated file.
 */
export function parseSegmentName(name: string, stem: string): SegmentId | null {
  if (name === `${stem}.jsonl`) return LEGACY_SEGMENT
  const prefix = `${stem}.`
  if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) return null
  const middle = name.slice(prefix.length, name.length - '.jsonl'.length)
  const match = /^(\d{4}-\d{2}-\d{2})\.(\d{3})$/.exec(middle)
  if (match?.[1] === undefined || match[2] === undefined) return null
  return { period: match[1], suffix: Number(match[2]) }
}

/**
 * The deterministic rotation decision.
 *
 * Periods may only move forward: a late record carrying an older `at` (the
 * original `sequence-gap` incident) must not be written into an already
 * retired, lexicographically earlier file, because that would break the
 * file-order-equals-`seq`-order invariant the reader relies on.
 */
export class RotationPolicy {
  /** The configured path, resolved once. */
  readonly path: string
  /** The directory holding the segments. */
  readonly dir: string
  /** The base name without `.jsonl`. */
  readonly stem: string
  /** The period length in days. */
  readonly days: number
  /** The size trigger in bytes. */
  readonly maxBytes: number
  /** Whether either trigger is active. */
  readonly enabled: boolean
  private readonly now: () => Date

  constructor(options: RotationOptions) {
    this.path = resolve(options.path)
    this.dir = dirname(this.path)
    const base = basename(this.path)
    this.stem = base.endsWith('.jsonl') ? base.slice(0, -'.jsonl'.length) : base
    this.days = options.rotationDays ?? DEFAULT_ROTATION_DAYS
    this.maxBytes = options.rotationMaxBytes ?? DEFAULT_ROTATION_MAX_BYTES
    this.now = options.now ?? (() => new Date())
    if (!Number.isSafeInteger(this.days) || this.days < 0) {
      throw new RangeError(`audit.rotationDays must be a non-negative integer, got ${String(this.days)}`)
    }
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes < 0) {
      throw new RangeError(`audit.rotationMaxBytes must be a non-negative integer, got ${String(this.maxBytes)}`)
    }
    this.enabled = this.days > 0 || this.maxBytes > 0
  }

  /** The absolute path of a segment; the configured path when rotation is off. */
  file(segment: SegmentId): string {
    return this.enabled ? join(this.dir, segmentName(this.stem, segment)) : this.path
  }

  /** The period the clock currently points at. */
  currentPeriod(): string {
    return periodOf(this.now(), this.days > 0 ? this.days : 1)
  }

  /**
   * Choose the segment for the next append.
   * @param current - the active segment, or `undefined` before the first append.
   * @param at - the record's append timestamp.
   * @param currentBytes - the bytes already in the active segment.
   * @param incomingBytes - the bytes the next batch will add.
   * @returns the segment and whether it differs from `current`.
   */
  choose(
    current: SegmentId | undefined,
    at: string | Date,
    currentBytes: number,
    incomingBytes: number,
  ): RotateDecision {
    if (!this.enabled) return { segment: LEGACY_SEGMENT, rotated: false }
    const period = periodOf(at, this.days > 0 ? this.days : 1)
    if (current === undefined || current.period === '') {
      return { segment: { period, suffix: 0 }, rotated: current !== undefined }
    }
    if (period > current.period) return { segment: { period, suffix: 0 }, rotated: true }
    if (period < current.period) return { segment: current, rotated: false }
    if (this.maxBytes > 0 && currentBytes > 0 && currentBytes + incomingBytes > this.maxBytes) {
      const suffix = current.suffix + 1
      if (suffix > MAX_SEGMENT_SUFFIX) {
        throw new RangeError(
          `audit rotation exhausted the three-digit suffix in period ${current.period}; shorten audit.rotationDays`,
        )
      }
      return { segment: { period: current.period, suffix }, rotated: true }
    }
    return { segment: current, rotated: false }
  }
}
