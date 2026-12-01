// SPDX-License-Identifier: Apache-2.0
/**
 * Audit verification for the control plane (D56, D58).
 *
 * The verifier reads **evidence**, not a producer's opinion: the records come
 * from the ledger through a source seam, and the anchor comes from the
 * checkpoint store. Two verdicts are reported independently, because they need
 * different evidence:
 *
 * - `integrity` — every record recomputes and links to its predecessor;
 * - `truncation` — the newest record matches a published checkpoint. Without
 *   an anchor the chain can be internally perfect and still have lost its tail.
 *
 * `valid` is the single bit a caller acts on. This is the contract, matching
 * the standalone `aifudogs-verify-chain`: `valid`
 * is true only when `integrity === 'verified'` AND `truncation === 'none'`. A
 * chain with no anchor is `integrity: verified`, `truncation: unknown` and
 * `valid: false` — never a green "verified"; `truncation: 'detected'` is likewise
 * a failure. Integrity alone is not a pass. The two verdicts stay separate
 * fields so an operator can see the intact-but-unanchored state explicitly
 * rather than a single misleading bit.
 *
 * Verification contract (owner decision 2026-11-19, drifts D1/D3/D4/D5/D7):
 * the control verifier is hardened to match the standalone one. A signed
 * checkpoint without a verifier, a foreign-chain anchor, a broken checkpoint
 * log and a local-only anchor are all refused with a named reason. A
 * request-pinned head is diagnostic only — it is reported in the verdict but
 * can never be the anchor of a `valid: true`. `valid: true` always requires a
 * witness copy of the checkpoint log.
 */

import {
  JsonlAnchorStore,
  checkpointPayload,
  streamNdjsonFile,
  verifyChainAsync,
  verifyCheckpointLog,
} from '@aifudogs/gateway-audit'
import type {
  AnchorStore,
  AuditCheckpoint,
  AuditRecord,
  ChainHead,
  CheckpointVerifier,
  HighWaterMark,
  VerificationReason,
} from '@aifudogs/gateway-audit'

/**
 * Why the verifier could not reach a verdict.
 *
 * `high-water-*` are the verifier-side rollback defences: the mark lives in the
 * control plane's database, outside the producer's writable filesystem. An
 * unreadable witness is a refusal, never a green "no anchor" verdict.
 */
export type VerifyFailureReason = VerificationReason | 'checkpoint-signature'
  | 'checkpoint-no-verifier' | 'checkpoint-identity' | 'checkpoint-log'
  | 'no-witness' | 'unauthenticated-anchor'
  | 'high-water-rollback' | 'high-water-fork' | 'evidence-unavailable'

/** Where one chain's evidence and anchor come from. */
export interface AuditChainSource {
  /** The chain's stable id, echoed in the result. */
  readonly chainId: string
  /**
   * The producer identity a trusted checkpoint must name. When set, a
   * checkpoint naming another ledger is refused (D4).
   */
  readonly ledgerId?: string
  /** The records in ledger order. Streamed, so the trail is not materialised. */
  records(): AsyncIterable<AuditRecord>
  /**
   * The newest published checkpoint. In a witnessed deployment this reads the
   * control-plane copy, not the ledger-adjacent anchor log, so a host-level
   * rewrite of the local log cannot choose the verifier's expected head.
   */
  checkpoint(): Promise<AuditCheckpoint | undefined>
  /**
   * Every checkpoint in the same log, oldest first. Enables the whole-log `prev`
   * linkage, rollback and genesis check before an anchor is trusted (D5). A
   * source without it can report a single checkpoint but cannot establish a
   * trusted log; `FileAuditChainSource` supplies it.
   */
  checkpointLog?(): Promise<AuditCheckpoint[]>
  /** The keyring entry for the checkpoint's `kid`; absent means "cannot check". */
  readonly verifier?: CheckpointVerifier
  /**
   * The verifier's high-water mark. When present it is observed only for
   * verified heads and a rollback/fork fails the verdict. Standalone profiles
   * leave it out and use `FileHighWaterMark` at startup instead.
   */
  readonly highWaterMark?: HighWaterMark
  /**
   * True when `checkpoint()` reads an independent witness copy rather than the
   * ledger-adjacent anchor log. Only a witnessed anchor can yield `valid: true`
   * (D7); a local-only anchor stays visible as a diagnostic.
   */
  readonly witnessed?: boolean
}

/** The integrity verdict: did the walk recompute every record? */
export type IntegrityVerdict = 'verified' | 'broken' | 'unknown'

/** The truncation verdict: does the tail match a published anchor? */
export type TruncationVerdict = 'none' | 'unknown' | 'detected'

/** What a verification reports. Counts and hashes only — never a record. */
export interface AuditVerification {
  /** The chain's id. */
  readonly chainId: string
  /**
   * The single pass bit: true only when `integrity === 'verified'` AND
   * `truncation === 'none'`, and the anchor came from a witness copy. Both
   * `unknown` (no trusted anchor) and `detected` are failures — integrity alone
   * is never a green verdict.
   */
  readonly valid: boolean
  /** The integrity verdict. */
  readonly integrity: IntegrityVerdict
  /** The truncation verdict. */
  readonly truncation: TruncationVerdict
  /** How many records the walk consumed. */
  readonly checked: number
  /** The head the walk reached; `null` for an empty ledger. */
  readonly head: ChainHead | null
  /** The first sequence that failed, when one did. */
  readonly brokenAt?: number
  /** Why it failed. */
  readonly reason?: VerifyFailureReason
  /**
   * The anchor the verdict considered. A `request` anchor and a local-only
   * `checkpoint` anchor are diagnostics: they never produce `valid: true`.
   */
  readonly checkpoint: {
    readonly seq: number
    readonly at: string
    /** A published checkpoint, or a request-pinned diagnostic head. */
    readonly anchor: 'checkpoint' | 'request'
    readonly signatureVerified: boolean
  } | null
  /** The anchor's age, when the clock was supplied. */
  readonly checkpointAgeSec?: number
  /** A degradation the operator must see. */
  readonly warning?: string
}

/** Options for {@link verifyAuditChain}. */
export interface VerifyAuditChainOptions {
  /**
   * An externally pinned head. **Diagnostic only** (D3): it may be reported in
   * the verdict but never serves as an anchor for `valid: true`. Without a
   * trusted checkpoint the verdict is `truncation: 'unknown'`, `valid: false`.
   */
  readonly expectedHead?: ChainHead
  /** The clock, for the checkpoint age. */
  readonly now?: Date
}

/**
 * Verify one chain against its witness-backed anchor.
 * @param source - where the evidence and the anchor come from.
 * @param options - a diagnostic pinned head and the clock.
 * @returns the verdict.
 */
export async function verifyAuditChain(
  source: AuditChainSource,
  options: VerifyAuditChainOptions = {},
): Promise<AuditVerification> {
  const requestHead = options.expectedHead
  let stored: AuditCheckpoint | undefined
  try {
    // A pinned head never suppresses the real anchor check: it is diagnostic,
    // so there is nothing to gain from skipping the witnessed store read. But
    // because the pin cannot anchor a verdict, do not look for an anchor when
    // one was supplied — report the pin instead (D3).
    stored = requestHead === undefined ? await source.checkpoint() : undefined
  } catch (error) {
    // An unreadable witness is not "no anchor": answering green would let a
    // producer hide a rewrite behind a failed read.
    return refusal(
      source.chainId,
      null,
      'evidence-unavailable',
      `the witness anchor could not be read: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  let checkpoint: AuditVerification['checkpoint'] = null
  if (stored !== undefined) {
    checkpoint = {
      seq: stored.seq,
      at: stored.at,
      anchor: 'checkpoint',
      signatureVerified: signatureVerified(stored, source.verifier),
    }
  }
  const label = stored === undefined ? '' : `${stored.chainId}@${stored.seq}`

  // D1: a signed checkpoint with no configured verifier is a refusal, matching
  // canonical `verifyAgainstCheckpoint` which throws in this case. The old
  // control path skipped the check and reported a green, unauthenticated anchor.
  if (stored !== undefined && stored.signature !== undefined && source.verifier === undefined) {
    return refusal(
      source.chainId,
      checkpoint,
      'checkpoint-no-verifier',
      `checkpoint ${label} is signed but no verifier is configured; it cannot anchor the verdict`,
    )
  }

  // A signature that does not verify is a failure of the anchor itself. Do not
  // walk the chain and report a green result on evidence we cannot trust.
  if (stored !== undefined && checkpoint !== null
    && stored.signature !== undefined && source.verifier !== undefined
    && !checkpoint.signatureVerified) {
    return refusal(
      source.chainId,
      checkpoint,
      'checkpoint-signature',
      `the checkpoint ${label} did not verify against its signature`,
    )
  }

  // D4: a signed (or unsigned) anchor naming another chain or ledger is not
  // this chain's trusted head. Identity is checked before any verdict, as in
  // canonical `trustedHeadFromCheckpoint`.
  if (stored !== undefined) {
    const mismatches: string[] = []
    if (stored.chainId !== source.chainId) {
      mismatches.push(`chainId ${stored.chainId} != ${source.chainId}`)
    }
    if (source.ledgerId !== undefined && stored.ledgerId !== source.ledgerId) {
      mismatches.push(`ledgerId ${stored.ledgerId} != ${source.ledgerId}`)
    }
    if (mismatches.length > 0) {
      return refusal(
        source.chainId,
        checkpoint,
        'checkpoint-identity',
        `checkpoint ${label} does not belong to this chain: ${mismatches.join(', ')}`,
      )
    }
  }

  // D5: the newest checkpoint alone cannot show a broken `prev` spine, a
  // rollback or a genesis reset in an earlier anchor. Verify the whole log
  // before trusting the head the route would pin the verdict to.
  if (stored !== undefined && source.checkpointLog !== undefined) {
    let anchors: AuditCheckpoint[]
    try {
      anchors = await source.checkpointLog()
    } catch (error) {
      return refusal(
        source.chainId,
        checkpoint,
        'evidence-unavailable',
        `the checkpoint log could not be read: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const log = verifyCheckpointLog(anchors)
    if (!log.valid) {
      return refusal(
        source.chainId,
        checkpoint,
        'checkpoint-log',
        `the checkpoint log is unusable at seq ${log.brokenAt ?? '?'}: ${log.reason ?? 'broken linkage'}`,
      )
    }
  }

  // D7: only an independent witness copy may anchor a green verdict. A
  // local-only anchor is still reported, but with a named diagnostic reason and
  // `truncation: 'unknown'`. D3 pins the other diagnostic path: a request head
  // without a published anchor behaves as "no anchor".
  const witnessed = stored !== undefined && source.witnessed === true
  let diagnostic: VerifyFailureReason | undefined
  if (stored !== undefined && !witnessed) diagnostic = 'no-witness'
  else if (stored === undefined && requestHead !== undefined) diagnostic = 'unauthenticated-anchor'
  const trustedCheckpoint = witnessed ? checkpoint : null

  let anchor: AuditVerification['checkpoint'] = checkpoint
  if (stored === undefined && requestHead !== undefined) {
    anchor = {
      seq: requestHead.seq,
      at: options.now?.toISOString() ?? new Date().toISOString(),
      anchor: 'request',
      signatureVerified: false,
    }
  }

  // Only a trusted, witnessed checkpoint may move the verifier's mark and pin
  // the walk's expected head. A lower or forked anchor must not erase where a
  // previous verification reached — the same fail-closed rule `loadTrustedAnchor`
  // applies at startup.
  if (trustedCheckpoint !== null && checkpoint !== null && source.highWaterMark !== undefined
    && checkpoint.signatureVerified) {
    const outcome = await source.highWaterMark.observe(source.chainId, { seq: stored!.seq, hash: stored!.hash })
    if (outcome === 'rollback' || outcome === 'fork') {
      return highWaterRefusal(
        source.chainId,
        checkpoint,
        outcome === 'rollback' ? 'high-water-rollback' : 'high-water-fork',
        `anchor ${stored!.seq} ${outcome === 'rollback' ? 'is older than' : 'forks'} the recorded high-water mark`,
      )
    }
  }

  const expected: ChainHead | undefined = trustedCheckpoint === null || stored === undefined
    ? undefined
    : { seq: stored.seq, hash: stored.hash }

  const result = await verifyChainAsync(source.records(), {
    ...(stored?.genesis === undefined ? {} : { genesis: stored.genesis }),
    ...(expected === undefined ? {} : { expectedHead: expected }),
  })

  const diagnosticWarning = diagnostic === 'no-witness'
    ? 'the anchor is a local-only copy with no independent witness; it cannot yield a valid verdict'
    : diagnostic === 'unauthenticated-anchor'
      ? 'a request-pinned head is diagnostic only and cannot anchor a valid verdict'
      : undefined

  if (!result.valid) {
    const truncation: TruncationVerdict = result.reason === 'tail-truncated' && trustedCheckpoint !== null
      ? 'detected'
      : 'unknown'
    const warnings: string[] = []
    if (truncation === 'detected') warnings.push('the ledger ends before the published checkpoint; the tail is missing')
    if (diagnosticWarning !== undefined) warnings.push(diagnosticWarning)
    return {
      chainId: source.chainId,
      valid: false,
      integrity: result.reason === 'tail-truncated' ? 'verified' : 'broken',
      truncation,
      checked: result.checked,
      head: result.head,
      ...(result.brokenAt === undefined ? {} : { brokenAt: result.brokenAt }),
      // A real walk failure is the primary reason; a diagnostic pin is still
      // reported in the warning beside it.
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      checkpoint: anchor,
      ...(anchor === null || options.now === undefined
        ? {}
        : { checkpointAgeSec: ageSeconds(options.now, anchor.at) }),
      ...(warnings.length === 0 ? {} : { warning: warnings.join('; ') }),
    }
  }

  // The walk's own head is the last thing observed: a fully rewritten ledger
  // cannot lower the mark even if no checkpoint was available to pin it.
  if (source.highWaterMark !== undefined && result.head !== null) {
    const outcome = await source.highWaterMark.observe(source.chainId, result.head)
    if (outcome === 'rollback' || outcome === 'fork') {
      return highWaterRefusal(
        source.chainId,
        anchor,
        outcome === 'rollback' ? 'high-water-rollback' : 'high-water-fork',
        `verified head ${result.head.seq} ${outcome === 'rollback' ? 'is older than' : 'forks'} the recorded high-water mark`,
      )
    }
  }

  const truncation: TruncationVerdict = trustedCheckpoint === null ? 'unknown' : 'none'
  const warnings: string[] = []
  if (trustedCheckpoint === null) {
    warnings.push(diagnosticWarning ?? 'no checkpoint is published for this chain; tail truncation cannot be detected')
  } else if (!trustedCheckpoint.signatureVerified) {
    warnings.push('the checkpoint is unsigned or its key is not configured; the anchor is unauthenticated')
  }

  return {
    chainId: source.chainId,
    // An intact walk without a witnessed anchor is not a pass: the tail could
    // be missing, and a local copy or request pin cannot rule that out.
    valid: truncation === 'none',
    integrity: 'verified',
    truncation,
    checked: result.checked,
    head: result.head,
    checkpoint: anchor,
    ...(diagnostic === undefined ? {} : { reason: diagnostic }),
    ...(anchor === null || options.now === undefined
      ? {}
      : { checkpointAgeSec: ageSeconds(options.now, anchor.at) }),
    ...(warnings.length === 0 ? {} : { warning: warnings.join('; ') }),
  }
}

/** A refused verification: no records were trusted, so no verdict was reached. */
function refusal(
  chainId: string,
  checkpoint: AuditVerification['checkpoint'],
  reason: VerifyFailureReason,
  warning: string,
): AuditVerification {
  return {
    chainId,
    valid: false,
    integrity: 'unknown',
    truncation: 'unknown',
    checked: 0,
    head: null,
    reason,
    checkpoint,
    warning,
  }
}

/** A refused verification whose only evidence problem is the high-water mark. */
function highWaterRefusal(
  chainId: string,
  checkpoint: AuditVerification['checkpoint'],
  reason: 'high-water-rollback' | 'high-water-fork',
  detail: string,
): AuditVerification {
  return refusal(chainId, checkpoint, reason, detail)
}

/** Whether a checkpoint's signature verified; an unsigned one is never "verified". */
function signatureVerified(checkpoint: AuditCheckpoint, verifier: CheckpointVerifier | undefined): boolean {
  if (checkpoint.signature === undefined || verifier === undefined) return false
  return verifier.verify(checkpointPayload(checkpoint), checkpoint.signature, checkpoint.kid)
}

/** Whole seconds between an anchor instant and now; never negative. */
function ageSeconds(now: Date, at: string): number {
  const millis = now.getTime() - Date.parse(at)
  return Number.isFinite(millis) ? Math.max(0, Math.round(millis / 1000)) : 0
}

/** Options for {@link FileAuditChainSource}. */
export interface FileAuditChainOptions {
  /** The chain's id. */
  readonly chainId: string
  /** The producer identity a trusted checkpoint must name. */
  readonly ledgerId?: string
  /** The NDJSON ledger to read. Never opened by the route itself. */
  readonly ledger: string
  /** The append-only anchor log the control plane publishes to. */
  readonly anchors: string
  /**
   * A separate store to read checkpoints from, e.g. the control-plane witness
   * copy. Absent means the local anchor log — a local-only, diagnostic anchor
   * that can never produce `valid: true` (D7).
   */
  readonly checkpointStore?: AnchorStore
  /** The verifier's high-water mark; the control plane supplies a database one. */
  readonly highWaterMark?: HighWaterMark
  /** The keyring entry for the checkpoint's `kid`. */
  readonly verifier?: CheckpointVerifier
}

/**
 * The standalone profile's projection of the evidence seam.
 *
 * The configured `ledger` purpose resolves to a file here; in a deployment
 * with a Postgres ledger the same {@link AuditChainSource} is filled by a
 * cursor instead. The route only ever sees the seam. A witnessed deployment
 * injects a {@link checkpointStore} backed by the control plane's database;
 * without one the source reads the local anchor log and reports a diagnostic,
 * never-green verdict rather than faking a witness.
 */
export class FileAuditChainSource implements AuditChainSource {
  readonly chainId: string
  readonly verifier?: CheckpointVerifier
  readonly highWaterMark?: HighWaterMark
  /** A checkpoint store other than the local anchor log is a witness copy. */
  readonly witnessed: boolean
  readonly ledgerId?: string
  private readonly ledger: string
  private readonly anchors: AnchorStore

  /**
   * @param options - the chain id, ledger, anchor log and optional witness.
   */
  constructor(options: FileAuditChainOptions) {
    this.chainId = options.chainId
    this.ledger = options.ledger
    this.anchors = options.checkpointStore ?? new JsonlAnchorStore(options.anchors)
    this.witnessed = options.checkpointStore !== undefined
    if (options.ledgerId !== undefined) this.ledgerId = options.ledgerId
    if (options.highWaterMark !== undefined) this.highWaterMark = options.highWaterMark
    if (options.verifier !== undefined) this.verifier = options.verifier
  }

  records(): AsyncIterable<AuditRecord> {
    return streamNdjsonFile(this.ledger)
  }

  async checkpoint(): Promise<AuditCheckpoint | undefined> {
    return this.anchors.latest(this.chainId)
  }

  checkpointLog(): Promise<AuditCheckpoint[]> {
    return this.anchors.read(this.chainId)
  }
}
