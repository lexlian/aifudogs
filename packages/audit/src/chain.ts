// SPDX-License-Identifier: Apache-2.0
/**
 * The append-only hash chain.
 *
 * ```
 * H₀ = genesis (64 zero hex characters by default)
 * Hₙ = SHA-256( Hₙ₋₁ ‖ canonical_json({ seq, at, mode, event }) )
 * ```
 *
 * The concatenation is over UTF-8 bytes; `prevHash` is always 64 lowercase
 * hex characters, so the boundary is unambiguous without a separator. The
 * canonical JSON of the payload is defined by {@link ./canonical.ts} — sorted
 * keys, stable escaping — which is what makes the chain verifiable in another
 * language, on another machine, years later.
 *
 * Every record carries its `seq`, `prevHash`, and `hash`. Mutating a middle
 * record breaks the recomputed `hash` at that sequence. **Truncating the
 * tail does not** — a shortened chain is still a consistent prefix. That is
 * why {@link verifyChain} takes an expected head from the checkpoint store
 * ({@link ./checkpoint.ts}), never from the ledger itself.
 */

import { canonicalJson, sha256Hex } from './canonical.ts'
import { DEFAULT_AUDIT_MODE, applyMode, isAuditMode } from './mode.ts'
import type { AuditEvent, AuditMode } from './mode.ts'

/** The genesis hash when no seed is supplied. */
export const GENESIS_HASH = '0'.repeat(64)

/** The position and hash of the newest record. */
export interface ChainHead {
  /** The sequence number of the head. */
  readonly seq: number
  /** Its hash. */
  readonly hash: string
}

/** One record in the chain. */
export interface AuditRecord {
  /** The 1-based monotonic sequence. */
  readonly seq: number
  /** When the record was appended, ISO-8601. */
  readonly at: string
  /** The logging mode in force for this record. */
  readonly mode: AuditMode
  /** The event, already shaped by the mode. */
  readonly event: AuditEvent
  /** The hash of the previous record, or the genesis hash. */
  readonly prevHash: string
  /** `SHA-256(prevHash ‖ canonical_json({ seq, at, mode, event }))`. */
  readonly hash: string
}

/** The record fields the hash covers. */
export type HashedRecord = Pick<AuditRecord, 'seq' | 'at' | 'mode' | 'event'>

/** Why verification stopped. */
export type VerificationReason =
  /** A record's `seq` is not the previous `seq` plus one. */
  | 'sequence-gap'
  /** A record's `prevHash` does not name the previous record's hash. */
  | 'previous-hash'
  /** A record's recomputed hash differs from the stored `hash`. */
  | 'record-hash'
  /** The chain is shorter than the expected head — the truncation trap. */
  | 'tail-truncated'
  /** The record at the checkpoint's sequence has a different hash. */
  | 'checkpoint-mismatch'
  /** The checkpoint's own signature does not verify. */
  | 'checkpoint-signature'
  /** The checkpoint names a signing key the verifier does not trust. */
  | 'checkpoint-key-unknown'
  /** The anchor went backwards — an older checkpoint replaced a newer one. */
  | 'checkpoint-rollback'

/** The result of a chain verification. */
export interface VerificationResult {
  /** True when every examined record verified and the head matched. */
  readonly valid: boolean
  /** How many records verified before a failure (all of them when valid). */
  readonly checked: number
  /** The head of the verified prefix, or null for an empty chain. */
  readonly head: ChainHead | null
  /** The sequence where verification broke, when it did. */
  readonly brokenAt?: number
  /** Why it broke, when it did. */
  readonly reason?: VerificationReason
}

/** Options shared by the verifiers. */
export interface VerifyOptions {
  /** The genesis hash to anchor sequence 1. Defaults to {@link GENESIS_HASH}. */
  readonly genesis?: string
  /**
   * The head published by the checkpoint store. Without it, tail truncation is
   * undetectable by construction.
   */
  readonly expectedHead?: ChainHead
  /**
   * A trusted head to start from. When set, the verifier accepts every
   * record at or before `start.seq` on trust — its hash was established by the
   * signed checkpoint chain, not by re-hashing here — and checks the records
   * from `start.seq + 1` onwards. `prev` is seeded with `start.hash`, so the
   * first record after the prefix must link to it.
   *
   * Only supply a head whose signature, identity and anchor-log linkage were
   * verified; see `trustedHeadFromCheckpoint` / `loadTrustedAnchor`. An empty
   * or corrupt prefix is invisible to a tail walk — the coverage check is what
   * detects it.
   *
   * `checked` in the result counts the records actually walked (the tail); the
   * returned `head` always carries the absolute sequence.
   */
  readonly start?: ChainHead
}

/** Options for {@link AuditChain}. */
export interface AuditChainOptions {
  /** The genesis hash. Defaults to {@link GENESIS_HASH}. */
  readonly genesis?: string
  /** The logging mode for appended records. Defaults to `metadata_only`. */
  readonly mode?: AuditMode
  /** The clock, injected so tests are deterministic. Defaults to `() => new Date()`. */
  readonly clock?: () => Date
}

/** Raised when a record cannot be trusted to have the audit wire shape. */
export class AuditRecordError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditRecordError'
  }
}

/**
 * The canonical payload of a record — the exact bytes (minus `prevHash`) the
 * hash covers.
 * @param record - the record, or the fields a new record will carry.
 * @returns the canonical JSON.
 */
export function recordPayload(record: HashedRecord): string {
  return canonicalJson({
    seq: record.seq,
    at: record.at,
    mode: record.mode,
    event: record.event,
  })
}

/**
 * Recompute a record's hash.
 * @param prevHash - the previous record's hash, or the genesis hash.
 * @param record - the hashed fields.
 * @returns the lowercase hex SHA-256.
 */
export function recordHash(prevHash: string, record: HashedRecord): string {
  return sha256Hex(`${prevHash}${recordPayload(record)}`)
}

/**
 * Verify a chain, optionally against an expected head.
 *
 * The expected head must come from the checkpoint store. A verifier that
 * derives it from the ledger verifies nothing: an attacker who deletes the
 * tail leaves a chain that is internally consistent.
 *
 * The walk is sequential and stops at the first failure, so a stream can be
 * passed directly: memory stays bounded by one record, not by the ledger
 * (D58 — a multi-GB trail must not be materialised).
 * @param records - the records in ledger order; an array or a streaming iterable.
 *   With `options.start`, this is the unanchored tail, beginning at `start.seq + 1`.
 * @param options - the genesis, the expected head, and an optional trusted start.
 * @returns the result; `brokenAt` and `reason` are set on failure.
 */
export function verifyChain(
  records: Iterable<AuditRecord>,
  options: VerifyOptions = {},
): VerificationResult {
  const walk = new ChainWalk(options)
  for (const record of records) {
    const failure = walk.step(record)
    if (failure !== undefined) return failure
  }
  return walk.finish()
}

/**
 * Verify a chain that arrives one record at a time.
 *
 * The same walk as {@link verifyChain}; it exists so the evidence can be read
 * from a file or a database cursor without materialising it (D58). Memory is
 * bounded by one record either way.
 * @param records - the records in ledger order; with `options.start`, the tail.
 * @param options - the genesis, the expected head, and an optional trusted start.
 * @returns the result; `brokenAt` and `reason` are set on failure.
 */
export async function verifyChainAsync(
  records: AsyncIterable<AuditRecord>,
  options: VerifyOptions = {},
): Promise<VerificationResult> {
  const walk = new ChainWalk(options)
  for await (const record of records) {
    const failure = walk.step(record)
    if (failure !== undefined) return failure
  }
  return walk.finish()
}

/**
 * The sequential chain walk shared by the sync and async verifiers.
 *
 * `step` returns a failure instead of throwing so a caller can stop reading as
 * soon as the evidence stops being trustworthy.
 */
export class ChainWalk {
  private readonly genesis: string
  private readonly expected: ChainHead | undefined
  private readonly start: ChainHead | undefined
  private prev: string
  private checked = 0

  /**
   * @param options - the genesis, the expected head, and an optional trusted start.
   */
  constructor(options: VerifyOptions = {}) {
    this.genesis = options.genesis ?? GENESIS_HASH
    this.expected = options.expectedHead
    this.start = options.start
    if (this.start !== undefined) assertChainHead(this.start, 'start')
    // A trusted prefix replaces the genesis as the link the first record must
    // follow. With no start this is exactly the old behaviour (prev = genesis).
    this.prev = this.start?.hash ?? this.genesis
  }

  /** The absolute sequence reached so far (the trusted prefix plus the tail). */
  private get position(): number {
    return (this.start?.seq ?? 0) + this.checked
  }

  /**
   * Consume one record.
   * @param record - the next record, in sequence (the first after `start.seq` when seeded).
   * @returns the failure, or `undefined` when the record verified.
   */
  step(record: AuditRecord): VerificationResult | undefined {
    const expectedSeq = this.position + 1
    if (record.seq !== expectedSeq || record.prevHash !== this.prev || recordHash(this.prev, record) !== record.hash) {
      const reason: VerificationReason =
        record.seq !== expectedSeq
          ? 'sequence-gap'
          : record.prevHash !== this.prev
            ? 'previous-hash'
            : 'record-hash'
      return {
        valid: false,
        checked: this.checked,
        head: this.currentHead(),
        brokenAt: record.seq,
        reason,
      }
    }
    if (this.expected !== undefined && this.expected.seq === record.seq && this.expected.hash !== record.hash) {
      return {
        valid: false,
        checked: this.checked,
        head: { seq: record.seq, hash: record.hash },
        brokenAt: record.seq,
        reason: 'checkpoint-mismatch',
      }
    }
    this.prev = record.hash
    this.checked++
    return undefined
  }

  /** The head reached so far, with its absolute sequence. */
  private currentHead(): ChainHead | null {
    if (this.start !== undefined) return { seq: this.position, hash: this.prev }
    return this.checked === 0 ? null : { seq: this.checked, hash: this.prev }
  }

  /**
   * The verdict after every record was consumed.
   *
   * Truncation is still checked against `expectedHead` in absolute sequence
   * space, so seeding the walk from a trusted prefix does not shorten the
   * expected tail by the size of that prefix.
   * @returns the result; a short chain against the expected head is truncated.
   */
  finish(): VerificationResult {
    const head = this.currentHead()
    const position = this.position
    const expected = this.expected
    if (expected !== undefined) {
      if (expected.seq > position) {
        return { valid: false, checked: this.checked, head, brokenAt: position + 1, reason: 'tail-truncated' }
      }
      if (this.start !== undefined && expected.seq < this.start.seq) {
        return { valid: false, checked: this.checked, head, brokenAt: this.start.seq, reason: 'checkpoint-rollback' }
      }
      if (this.start !== undefined && expected.seq === this.start.seq && expected.hash !== this.start.hash) {
        return { valid: false, checked: this.checked, head, brokenAt: this.start.seq, reason: 'checkpoint-mismatch' }
      }
      if (expected.seq === 0 && expected.hash !== this.genesis) {
        return { valid: false, checked: this.checked, head, brokenAt: 1, reason: 'checkpoint-mismatch' }
      }
    }
    return { valid: true, checked: this.checked, head }
  }
}

/** Fail loudly on a malformed trusted head rather than trusting a garbage seed. */
function assertChainHead(head: ChainHead, field: string): void {
  if (!Number.isSafeInteger(head.seq) || head.seq < 0) {
    throw new AuditRecordError(`${field}.seq must be a non-negative safe integer`)
  }
  if (typeof head.hash !== 'string' || !/^[0-9a-f]{64}$/.test(head.hash)) {
    throw new AuditRecordError(`${field}.hash must be 64 lowercase hex characters`)
  }
}

/**
 * Parse an untrusted value into an {@link AuditRecord}.
 *
 * Verification must start from validated shapes: an object with a
 * non-integer `seq` would make "the sequence broke" indistinguishable from
 * "the record was never a record".
 * @param value - the parsed JSON value.
 * @returns the record.
 * @throws AuditRecordError - when the value is not a well-formed record.
 */
export function parseRecord(value: unknown): AuditRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AuditRecordError('an audit record must be an object')
  }
  const source = value as Record<string, unknown>

  const seq = source.seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) {
    throw new AuditRecordError('an audit record must carry a positive integer `seq`')
  }
  const at = source.at
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) {
    throw new AuditRecordError(`record ${seq}: \`at\` must be an ISO-8601 timestamp`)
  }
  const mode = source.mode
  if (!isAuditMode(mode)) {
    throw new AuditRecordError(`record ${seq}: \`mode\` must be metadata_only or full_payload`)
  }
  const prevHash = source.prevHash
  const hash = source.hash
  if (typeof prevHash !== 'string' || !/^[0-9a-f]{64}$/.test(prevHash)) {
    throw new AuditRecordError(`record ${seq}: \`prevHash\` must be 64 lowercase hex characters`)
  }
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) {
    throw new AuditRecordError(`record ${seq}: \`hash\` must be 64 lowercase hex characters`)
  }

  const event = source.event
  if (typeof event !== 'object' || event === null || Array.isArray(event)) {
    throw new AuditRecordError(`record ${seq}: \`event\` must be an object`)
  }
  const fields = event as Record<string, unknown>
  for (const field of ['type', 'actor', 'action'] as const) {
    if (typeof fields[field] !== 'string') {
      throw new AuditRecordError(`record ${seq}: event.${field} must be a string`)
    }
  }
  for (const field of ['target', 'requestId', 'traceId', 'orgId', 'input', 'output', 'inputHash', 'outputHash'] as const) {
    if (fields[field] !== undefined && typeof fields[field] !== 'string') {
      throw new AuditRecordError(`record ${seq}: event.${field} must be a string when present`)
    }
  }
  if (fields.outcome !== undefined && fields.outcome !== 'allow' && fields.outcome !== 'deny' && fields.outcome !== 'error') {
    throw new AuditRecordError(`record ${seq}: event.outcome must be allow, deny, or error when present`)
  }
  if (
    fields.metadata !== undefined &&
    (typeof fields.metadata !== 'object' || fields.metadata === null || Array.isArray(fields.metadata))
  ) {
    throw new AuditRecordError(`record ${seq}: event.metadata must be an object when present`)
  }

  return {
    seq,
    at,
    mode,
    event: event as AuditEvent,
    prevHash,
    hash,
  }
}

/**
 * The append-only chain.
 *
 * One instance owns one ledger. It is deliberately not shareable: `append`
 * is synchronous and single-writer, which is what keeps `seq` gap-free. A
 * second writer must be a second chain (one per shard) or go through a store
 * that serializes appends.
 */
export class AuditChain {
  private readonly entries: AuditRecord[] = []
  private readonly genesis: string
  private readonly clock: () => Date
  /** A trusted prefix this chain was resumed from; not an audit record. */
  private seed: ChainHead | undefined

  /** The mode used when `append` is called without an explicit override. */
  mode: AuditMode

  constructor(options: AuditChainOptions = {}) {
    this.genesis = options.genesis ?? GENESIS_HASH
    this.mode = options.mode ?? DEFAULT_AUDIT_MODE
    this.clock = options.clock ?? (() => new Date())
  }

  /**
   * Resume a chain from records read off disk.
   *
   * The records are trusted to be the chain's own output; {@link verify} — or
   * {@link verifyTo} against a checkpoint — is what proves it, so a caller
   * resumes and then verifies before serving.
   * @param records - the records, ascending `seq`.
   * @param options - the genesis, mode, and clock.
   * @returns the chain, positioned after the last record.
   */
  static resume(records: readonly AuditRecord[], options: AuditChainOptions = {}): AuditChain {
    const chain = new AuditChain(options)
    // A spread passes every record as a separate argument: past ~100k records
    // V8 overflows the call stack. A real audit log reaches that size, so copy
    // one at a time instead — same result, no argument-count limit.
    for (const record of records) chain.entries.push(record)
    return chain
  }

  /**
   * Resume from a verified trusted head plus its unanchored tail.
   *
   * The head is held as a seed, not fabricated into an {@link AuditRecord}:
   * only `seq` and `hash` are known from the checkpoint. `append` continues at
   * `head.seq + 1` linked to `head.hash`, `head()` reports the seeded head until
   * a tail record exists, and `verify()` starts its walk at the seed. The
   * prefix itself is trusted by its signature, not re-hashed here.
   * @param head - the verified checkpoint head (the trusted prefix).
   * @param records - the tail, ascending `seq`, beginning at `head.seq + 1`.
   * @param options - the genesis, mode, and clock.
   * @returns the chain, positioned after the tail.
   */
  static resumeFrom(head: ChainHead, records: readonly AuditRecord[], options: AuditChainOptions = {}): AuditChain {
    assertChainHead(head, 'head')
    const chain = new AuditChain(options)
    chain.seed = { seq: head.seq, hash: head.hash }
    for (const record of records) chain.entries.push(record)
    return chain
  }

  /**
   * Append an event.
   * @param event - the event; its text is shaped by the mode before hashing.
   * @param mode - overrides the chain's default mode for this record.
   * @returns the record as written.
   */
  append(event: AuditEvent, mode: AuditMode = this.mode): AuditRecord {
    const last = this.entries[this.entries.length - 1]
    const seq = last === undefined ? (this.seed?.seq ?? 0) + 1 : last.seq + 1
    const prevHash = last === undefined ? (this.seed?.hash ?? this.genesis) : last.hash
    const at = this.clock().toISOString()
    const shaped = applyMode(event, mode)
    const hashed: HashedRecord = { seq, at, mode, event: shaped }
    const record: AuditRecord = {
      seq,
      at,
      mode,
      event: shaped,
      prevHash,
      hash: recordHash(prevHash, hashed),
    }
    this.entries.push(record)
    return record
  }

  /**
   * The records written so far, in order.
   * @returns a read-only view of the ledger.
   */
  records(): readonly AuditRecord[] {
    return this.entries
  }

  /**
   * The newest record's position and hash.
   * @returns the head, or null before the first append.
   */
  head(): ChainHead | null {
    const last = this.entries[this.entries.length - 1]
    if (last !== undefined) return { seq: last.seq, hash: last.hash }
    return this.seed === undefined ? null : { seq: this.seed.seq, hash: this.seed.hash }
  }

  /**
   * Verify this chain.
   * @param options - the genesis and the expected head from the checkpoint store.
   * @returns the result.
   */
  verify(options: VerifyOptions = {}): VerificationResult {
    return verifyChain(this.entries, {
      genesis: this.genesis,
      ...(this.seed === undefined ? {} : { start: this.seed }),
      ...options,
    })
  }

  /**
   * Verify this chain against an expected head — the truncation check.
   * @param expectedHead - the head published by the checkpoint store.
   * @returns the result.
   */
  verifyTo(expectedHead: ChainHead): VerificationResult {
    return this.verify({ expectedHead })
  }
}
