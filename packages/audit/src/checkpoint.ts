// SPDX-License-Identifier: Apache-2.0
/**
 * Head checkpoints (D56, D58).
 *
 * A hash chain detects modification, reordering, and middle deletion, but not
 * **end truncation** — deleting the newest records leaves a consistent prefix.
 * The control is a head checkpoint published to a store that is separate from
 * the ledger. Verification then takes the expected head from the checkpoint,
 * never from the ledger:
 *
 * ```
 * publishCheckpoint({ chainId, ledgerId, head, at }) → AuditCheckpoint
 * verifyAgainstCheckpoint(records, checkpoint)       → VerificationResult
 * ```
 *
 * The signature covers the canonical JSON of every field except `signature`.
 * Signing itself is a seam: a KMS-held key lives in the deployment, not in
 * this package; {@link ./signing.ts} supplies the
 * dependency-free Ed25519 implementation. A signed checkpoint verified without
 * a verifier is an error, not a pass: degrade visibly, never silently.
 *
 * D58 extends the record so the lifecycle is operable: `version`, `ledgerId`
 * (which producer wrote the chain), `genesis` (detects a silent reset),
 * `records` (a cross-check against `seq`), `alg`/`kid` (signature provenance),
 * and `prev` (the previous checkpoint, so deleting the newest anchor is
 * detectable — see {@link verifyCheckpointLog}).
 */

import { canonicalJson } from './canonical.ts'
import { GENESIS_HASH, verifyChain } from './chain.ts'
import type { AuditRecord, ChainHead, VerificationResult } from './chain.ts'

/** The signature algorithm a checkpoint may carry. */
export type CheckpointAlgorithm = 'Ed25519'

/** The checkpoint schema version this package writes. */
export const CHECKPOINT_VERSION = 1

/** A published head. The checkpoint store holds these, not the ledger. */
export interface AuditCheckpoint {
  /** The schema version; {@link CHECKPOINT_VERSION} today. */
  readonly version: typeof CHECKPOINT_VERSION
  /** The ledger's identity — one chain per shard or producer. Never reused. */
  readonly chainId: string
  /** The producer that wrote the chain (`dp-1`), so a chain cannot be renamed. */
  readonly ledgerId: string
  /** The genesis hash the chain started from; detects a silent reset. */
  readonly genesis: string
  /** The head sequence at publication time. */
  readonly seq: number
  /** The head hash at publication time. */
  readonly hash: string
  /** When the checkpoint was published, ISO-8601. Informational; order by `seq`. */
  readonly at: string
  /** The record count; equals `seq` for a gap-free chain. */
  readonly records: number
  /** The signature algorithm, present exactly when `signature` is. */
  readonly alg?: CheckpointAlgorithm
  /** The signing key's identity, present exactly when `signature` is. */
  readonly kid?: string
  /** The previous checkpoint's head — the rollback defence. */
  readonly prev?: ChainHead
  /** The signer's signature over {@link checkpointPayload}, when signed. */
  readonly signature?: string
}

/** Something that can sign a canonical payload — a KMS adapter in production. */
export interface CheckpointSigner {
  /** The algorithm, so the checkpoint records its provenance. */
  readonly alg?: CheckpointAlgorithm
  /** The key identity, so the verifier can select the key. */
  readonly kid?: string
  /**
   * Sign a canonical payload.
   * @param canonical - the canonical JSON.
   * @returns the signature.
   */
  sign(canonical: string): string
}

/** Something that can verify a checkpoint signature. */
export interface CheckpointVerifier {
  /**
   * Verify a signature over a canonical payload.
   * @param canonical - the canonical JSON.
   * @param signature - the signature produced by the signer.
   * @param kid - the key the checkpoint names, when it names one.
   * @returns true when the signature is valid.
   */
  verify(canonical: string, signature: string, kid?: string): boolean
}

/** Options for {@link publishCheckpoint}. */
export interface PublishCheckpointOptions {
  /** The ledger identity. */
  readonly chainId: string
  /** The producer identity that wrote the chain. */
  readonly ledgerId: string
  /** The head to publish. */
  readonly head: ChainHead
  /** When it is published; injected so tests are deterministic. */
  readonly at: Date
  /** The chain's genesis hash; defaults to {@link GENESIS_HASH}. */
  readonly genesis?: string
  /** The previous checkpoint's head, when one exists. */
  readonly prev?: ChainHead
  /** The record count; defaults to `head.seq`. */
  readonly records?: number
  /** The signature algorithm; defaults to the signer's. */
  readonly alg?: CheckpointAlgorithm
  /** The key identity; defaults to the signer's. */
  readonly kid?: string
  /** The signer. Omitted for an unsigned local chain (reported as such). */
  readonly signer?: CheckpointSigner
}

/** Options for {@link verifyAgainstCheckpoint}. */
export interface VerifyAgainstCheckpointOptions {
  /** The genesis hash, when the chain was seeded with one. */
  readonly genesis?: string
  /** The verifier. Required when the checkpoint carries a signature. */
  readonly verifier?: CheckpointVerifier
  /**
   * A verified trusted head. When supplied, `records` is the unanchored
   * tail starting at `start.seq + 1`; the checkpoint may then be the same head.
   * Without it the full chain is walked from genesis, as before.
   */
  readonly start?: ChainHead
}

/** Raised when a checkpoint cannot be used as the verification anchor. */
export class AuditCheckpointError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AuditCheckpointError'
  }
}

/** Why an anchor log is unusable or has been tampered with. */
export type CheckpointLogReason =
  /** Two checkpoints belong to different chains/ledgers. */
  | 'checkpoint-chain-mismatch'
  /** The genesis changed between checkpoints — a silent chain reset. */
  | 'checkpoint-genesis'
  /** The sequence did not increase. */
  | 'checkpoint-seq'
  /** `prev` does not name the previous checkpoint's head. */
  | 'checkpoint-prev'
  /** The log went backwards — an older anchor replaced a newer one. */
  | 'checkpoint-rollback'

/** The result of verifying an anchor log. */
export interface CheckpointLogResult {
  /** True when every checkpoint links to its predecessor. */
  readonly valid: boolean
  /** How many checkpoints verified before a failure (all of them when valid). */
  readonly checked: number
  /** The highest head the log reached. */
  readonly head: ChainHead | null
  /** The sequence where linkage broke, when it did. */
  readonly brokenAt?: number
  /** Why it broke, when it did. */
  readonly reason?: CheckpointLogReason
}

/** The canonical payload a checkpoint signature covers. */
export function checkpointPayload(checkpoint: AuditCheckpoint): string {
  return canonicalJson({
    version: checkpoint.version,
    chainId: checkpoint.chainId,
    ledgerId: checkpoint.ledgerId,
    genesis: checkpoint.genesis,
    seq: checkpoint.seq,
    hash: checkpoint.hash,
    at: checkpoint.at,
    records: checkpoint.records,
    ...(checkpoint.alg === undefined ? {} : { alg: checkpoint.alg }),
    ...(checkpoint.kid === undefined ? {} : { kid: checkpoint.kid }),
    ...(checkpoint.prev === undefined
      ? {}
      : { prev: { seq: checkpoint.prev.seq, hash: checkpoint.prev.hash } }),
  })
}

/**
 * Publish a head checkpoint, signing it when a signer is supplied.
 * @param options - the identities, the head, the time, and the optional signer.
 * @returns the checkpoint.
 * @throws AuditCheckpointError - when the inputs cannot form a valid anchor.
 */
export function publishCheckpoint(options: PublishCheckpointOptions): AuditCheckpoint {
  const { chainId, ledgerId, head } = options
  const genesis = options.genesis ?? GENESIS_HASH
  const records = options.records ?? head.seq
  const alg = options.alg ?? options.signer?.alg
  const kid = options.kid ?? options.signer?.kid

  if (chainId.length === 0) throw new AuditCheckpointError('a checkpoint needs a chainId')
  if (ledgerId.length === 0) throw new AuditCheckpointError('a checkpoint needs a ledgerId')
  assertHead(head, 'head')
  assertGenesis(genesis)
  if (records !== head.seq) {
    throw new AuditCheckpointError(`the record count (${records}) must equal the head seq (${head.seq})`)
  }
  if (options.prev !== undefined) {
    assertHead(options.prev, 'prev')
    if (options.prev.seq >= head.seq) {
      throw new AuditCheckpointError('the previous checkpoint must have a lower seq than the head')
    }
  }
  if (options.signer !== undefined && (alg === undefined || kid === undefined)) {
    throw new AuditCheckpointError('a signed checkpoint needs `alg` and `kid` (AP8)')
  }

  const at = options.at
  if (Number.isNaN(at.getTime())) throw new AuditCheckpointError('the checkpoint time is invalid')

  const base: AuditCheckpoint = {
    version: CHECKPOINT_VERSION,
    chainId,
    ledgerId,
    genesis,
    seq: head.seq,
    hash: head.hash,
    at: at.toISOString(),
    records,
    ...(alg === undefined ? {} : { alg }),
    ...(kid === undefined ? {} : { kid }),
    ...(options.prev === undefined ? {} : { prev: { seq: options.prev.seq, hash: options.prev.hash } }),
  }
  if (options.signer === undefined) return base
  return { ...base, signature: options.signer.sign(checkpointPayload(base)) }
}

/**
 * Verify a chain against a published checkpoint.
 *
 * The checkpoint supplies the expected head; the ledger does not. A signed
 * checkpoint without a verifier throws — an unverified signature must not be
 * reported as a valid control.
 * @param records - the records, in ledger order; an array or a stream.
 * @param checkpoint - the published checkpoint.
 * @param options - the genesis and the signature verifier.
 * @returns the verification result.
 * @throws AuditCheckpointError - when a signature is present but no verifier is supplied.
 */
export function verifyAgainstCheckpoint(
  records: Iterable<AuditRecord>,
  checkpoint: AuditCheckpoint,
  options: VerifyAgainstCheckpointOptions = {},
): VerificationResult {
  if (checkpoint.signature !== undefined) {
    if (options.verifier === undefined) {
      throw new AuditCheckpointError(
        `checkpoint ${checkpoint.chainId}@${checkpoint.seq} is signed; supply a verifier to check it`,
      )
    }
    if (!options.verifier.verify(checkpointPayload(checkpoint), checkpoint.signature, checkpoint.kid)) {
      return {
        valid: false,
        checked: 0,
        head: null,
        brokenAt: checkpoint.seq,
        reason: 'checkpoint-signature',
      }
    }
  }
  return verifyChain(records, {
    expectedHead: checkpoint,
    ...(options.genesis === undefined ? {} : { genesis: options.genesis }),
    ...(options.start === undefined ? {} : { start: options.start }),
  })
}

/**
 * Verify an anchor log.
 *
 * Two things an attacker can do to a single checkpoint are detectable only
 * across the log: delete the newest anchor (rollback), and present an older
 * one. Each checkpoint's `prev` names its predecessor, and the sequence must
 * increase; a log that goes backwards is a rollback, not an older view.
 *
 * Signatures are not re-checked here — {@link verifyAgainstCheckpoint} owns
 * that, with the key that matches the checkpoint's `kid`.
 * @param checkpoints - the anchors, oldest first.
 * @returns what the walk observed.
 */
export function verifyCheckpointLog(checkpoints: readonly AuditCheckpoint[]): CheckpointLogResult {
  let previous: AuditCheckpoint | undefined
  let checked = 0
  for (const checkpoint of checkpoints) {
    if (previous !== undefined) {
      const reason = linkReason(previous, checkpoint)
      if (reason !== undefined) {
        return {
          valid: false,
          checked,
          head: { seq: previous.seq, hash: previous.hash },
          brokenAt: checkpoint.seq,
          reason,
        }
      }
    }
    previous = checkpoint
    checked++
  }
  return {
    valid: true,
    checked,
    head: previous === undefined ? null : { seq: previous.seq, hash: previous.hash },
  }
}

/** Why a checkpoint cannot be used as the trusted prefix. */
export type UntrustedCheckpointReason =
  /** No anchor has been published for this chain yet. */
  | 'no-anchor'
  /** The anchor carries no signature — it proves a head, not who published it. */
  | 'unsigned'
  /** No verification key was configured, so a signature cannot be checked. */
  | 'no-verifier'
  /** The anchor names a `kid` the verifier does not hold. */
  | 'unknown-key'
  /** The signature did not verify (this also covers an unknown kid on simple verifiers). */
  | 'signature'
  /** `chainId`, `ledgerId` or `genesis` does not match this chain. */
  | 'identity'

/** Options for deriving a trusted head from a checkpoint. */
export interface TrustedCheckpointOptions {
  /** The chain the checkpoint must name; a mismatch is refused. */
  readonly chainId: string
  /** The producer the checkpoint must name; a mismatch is refused. */
  readonly ledgerId: string
  /** The chain's genesis; defaults to {@link GENESIS_HASH}. */
  readonly genesis?: string
  /**
   * The verifier holding the trusted `checkpoint.verifyKeys` keyring. It is
   * mandatory for a signed checkpoint; an absent or unknown key is a refusal,
   * never silent trust.
   */
  readonly verifier?: CheckpointVerifier
}

/** The result of turning a checkpoint into a `VerifyOptions.start`. */
export interface TrustedCheckpointResult {
  /** True only when the signature, the key identity and all fields verified. */
  readonly trusted: boolean
  /** The `VerifyOptions.start` on success; `undefined` means "walk from genesis". */
  readonly start: ChainHead | undefined
  /** Why the checkpoint was refused, when it was. */
  readonly reason?: UntrustedCheckpointReason
  /** A loggable explanation of the refusal. */
  readonly detail?: string
}

/**
 * Derive {@link VerifyOptions.start} from a checkpoint that is safe to trust.
 *
 * Signature verification is **mandatory**: an unsigned checkpoint, a missing
 * verifier, an unknown `kid`, or a bad signature all yield `trusted: false` and
 * `start: undefined`, so the caller falls back to a full walk from genesis and
 * emits a visible diagnostic. The `prev` linkage and the high-water-mark
 * rollback check belong to the anchor log; the startup helper
 * `loadTrustedAnchor` in `anchor.ts` runs those before calling this function.
 *
 * `chainId`, `ledgerId` and `genesis` must match too — a valid signature over a
 * different chain's anchor is not this chain's trusted head.
 * @param checkpoint - the candidate checkpoint, or `undefined` when none exists.
 * @param options - the identities to require and the verifier to use.
 * @returns the trusted start, or a reason to fall back.
 */
export function trustedHeadFromCheckpoint(
  checkpoint: AuditCheckpoint | undefined,
  options: TrustedCheckpointOptions,
): TrustedCheckpointResult {
  const refuse = (
    reason: UntrustedCheckpointReason,
    detail: string,
  ): TrustedCheckpointResult => ({ trusted: false, start: undefined, reason, detail })

  if (checkpoint === undefined) {
    return refuse('no-anchor', 'no checkpoint has been published for this chain')
  }
  const label = `${checkpoint.chainId}@${checkpoint.seq}`
  if (checkpoint.signature === undefined) {
    return refuse('unsigned', `checkpoint ${label} is unsigned; it cannot be a trust root`)
  }
  if (options.verifier === undefined) {
    return refuse('no-verifier', `checkpoint ${label} is signed but no verifyKeys are configured`)
  }
  if (checkpoint.kid === undefined || checkpoint.kid.length === 0) {
    return refuse('unknown-key', `checkpoint ${label} is signed without a kid`)
  }
  // A keyring can name an unknown kid explicitly; simple verifiers only fail
  // the signature check below, which is equally fail-closed.
  if (verifierKnowsKid(options.verifier, checkpoint.kid) === false) {
    return refuse('unknown-key', `checkpoint ${label} names untrusted key ${checkpoint.kid}`)
  }

  const mismatches: string[] = []
  if (checkpoint.chainId !== options.chainId) mismatches.push(`chainId ${checkpoint.chainId} != ${options.chainId}`)
  if (checkpoint.ledgerId !== options.ledgerId) mismatches.push(`ledgerId ${checkpoint.ledgerId} != ${options.ledgerId}`)
  const genesis = options.genesis ?? GENESIS_HASH
  if (checkpoint.genesis !== genesis) mismatches.push(`genesis ${checkpoint.genesis} != ${genesis}`)
  if (mismatches.length > 0) return refuse('identity', `checkpoint ${label} does not belong to this chain: ${mismatches.join(', ')}`)

  if (!options.verifier.verify(checkpointPayload(checkpoint), checkpoint.signature, checkpoint.kid)) {
    return refuse('signature', `checkpoint ${label} has an invalid signature for key ${checkpoint.kid}`)
  }
  return { trusted: true, start: { seq: checkpoint.seq, hash: checkpoint.hash } }
}

/** Options for {@link checkAnchorCoverage}. */
export interface AnchorCoverageOptions {
  /** The first retained record sequence, inclusive. Defaults to 1. */
  readonly earliestSeq?: number
  /** The last retained record sequence, inclusive — normally the trusted head's seq. */
  readonly latestSeq: number
  /**
   * Fetch the record at `seq`, or `undefined` when no record is retained there.
   * An index over the rotated log makes this O(1) per anchor; a scan is fine too.
   */
  readonly recordAt: (seq: number) => AuditRecord | undefined | Promise<AuditRecord | undefined>
}

/** What the anchor-vs-record coverage check found. */
export interface AnchorCoverageResult {
  /** How many retained anchors fell inside the record range and were checked. */
  readonly checked: number
  /** Anchor sequences with no record at all — a deleted anchored prefix. */
  readonly missing: readonly number[]
  /** Anchor sequences whose record hash disagrees with the signed anchor. */
  readonly mismatched: readonly number[]
  /** True when every in-range anchor had a record with the matching hash. */
  readonly covered: boolean
}

/**
 * Check that retained anchors still have a record at their sequence with the
 * same hash.
 *
 * A trusted-prefix walk skips everything at or before the trusted head, so a
 * deleted *prefix* is invisible to it: the tail still links to the head hash
 * and the walk reports success. Anchors are the integrity spine; for every one
 * whose `seq` is inside the retained record range, the record must still be
 * there. An anchor outside that range was pruned by retention, not deleted by
 * an attacker, and is skipped.
 *
 * The caller must fail startup with a loud diagnostic when `covered` is
 * false — never log the gaps and carry on with a trusted-prefix walk.
 * @param anchors - the retained anchor log, oldest first.
 * @param options - the retained record range and a lookup by sequence.
 * @returns the missing and mismatched sequences.
 */
export async function checkAnchorCoverage(
  anchors: readonly AuditCheckpoint[],
  options: AnchorCoverageOptions,
): Promise<AnchorCoverageResult> {
  const earliest = options.earliestSeq ?? 1
  const missing: number[] = []
  const mismatched: number[] = []
  let checked = 0
  for (const anchor of anchors) {
    if (anchor.seq < earliest || anchor.seq > options.latestSeq) continue
    checked++
    const record = await options.recordAt(anchor.seq)
    if (record === undefined || record.seq !== anchor.seq) {
      missing.push(anchor.seq)
      continue
    }
    if (record.hash !== anchor.hash) mismatched.push(anchor.seq)
  }
  return {
    checked,
    missing,
    mismatched,
    covered: missing.length === 0 && mismatched.length === 0,
  }
}

/**
 * Parse an untrusted value into an {@link AuditCheckpoint}.
 *
 * A stored anchor is input, not a trusted object: a checkpoint with a string
 * `seq` or a missing `kid` must fail here, where the failure is named, rather
 * than make a later comparison quietly meaningless.
 * @param value - the parsed JSON value.
 * @returns the checkpoint.
 * @throws AuditCheckpointError - when the value is not a well-formed checkpoint.
 */
export function parseCheckpoint(value: unknown): AuditCheckpoint {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AuditCheckpointError('a checkpoint must be an object')
  }
  const source = value as Record<string, unknown>
  if (source.version !== CHECKPOINT_VERSION) {
    throw new AuditCheckpointError(`a checkpoint must carry version ${CHECKPOINT_VERSION}`)
  }
  const chainId = requireString(source.chainId, 'chainId')
  const ledgerId = requireString(source.ledgerId, 'ledgerId')
  const genesis = requireHash(source.genesis, 'genesis')
  const seq = requireSeq(source.seq, 'seq')
  const hash = requireHash(source.hash, 'hash')
  const at = requireString(source.at, 'at')
  if (Number.isNaN(Date.parse(at))) throw new AuditCheckpointError('checkpoint `at` must be an ISO-8601 timestamp')
  const records = requireSeq(source.records, 'records')
  if (records !== seq) {
    throw new AuditCheckpointError(`checkpoint \`records\` (${records}) must equal \`seq\` (${seq})`)
  }

  const signature = source.signature
  const alg = source.alg
  const kid = source.kid
  if (signature !== undefined) {
    if (typeof signature !== 'string' || signature.length === 0) {
      throw new AuditCheckpointError('checkpoint `signature` must be a non-empty string')
    }
    if (alg !== 'Ed25519') {
      throw new AuditCheckpointError('a signed checkpoint must name its `alg` (Ed25519)')
    }
    if (typeof kid !== 'string' || kid.length === 0) {
      throw new AuditCheckpointError('a signed checkpoint must name its `kid` (AP8)')
    }
  } else if (alg !== undefined || kid !== undefined) {
    throw new AuditCheckpointError('a checkpoint without a signature must not carry `alg` or `kid`')
  }

  let prev: ChainHead | undefined
  if (source.prev !== undefined) {
    if (typeof source.prev !== 'object' || source.prev === null || Array.isArray(source.prev)) {
      throw new AuditCheckpointError('checkpoint `prev` must be an object')
    }
    const raw = source.prev as Record<string, unknown>
    const prevSeq = requireSeq(raw.seq, 'prev.seq')
    if (prevSeq >= seq) throw new AuditCheckpointError('checkpoint `prev.seq` must be lower than `seq`')
    prev = { seq: prevSeq, hash: requireHash(raw.hash, 'prev.hash') }
  }

  return {
    version: CHECKPOINT_VERSION,
    chainId,
    ledgerId,
    genesis,
    seq,
    hash,
    at,
    records,
    ...(alg === undefined ? {} : { alg }),
    ...(typeof kid === 'string' ? { kid } : {}),
    ...(prev === undefined ? {} : { prev }),
    ...(signature === undefined ? {} : { signature }),
  }
}

/**
 * Ask a verifier whether it holds a key, when it can answer. Keyrings can name
 * an unknown `kid` explicitly (a better diagnostic than a generic bad
 * signature); a single-key verifier just fails verification below.
 */
function verifierKnowsKid(verifier: CheckpointVerifier, kid: string): boolean | undefined {
  const probe = verifier as CheckpointVerifier & { verifierFor?: (kid: string | undefined) => unknown }
  if (typeof probe.verifierFor !== 'function') return undefined
  return probe.verifierFor(kid) !== undefined
}

/** Why `next` does not follow `previous`, when it does not. */
function linkReason(previous: AuditCheckpoint, next: AuditCheckpoint): CheckpointLogReason | undefined {
  if (previous.chainId !== next.chainId || previous.ledgerId !== next.ledgerId) return 'checkpoint-chain-mismatch'
  if (previous.genesis !== next.genesis) return 'checkpoint-genesis'
  if (next.seq <= previous.seq) return 'checkpoint-rollback'
  if (next.prev === undefined) return 'checkpoint-prev'
  if (next.prev.seq !== previous.seq || next.prev.hash !== previous.hash) return 'checkpoint-prev'
  return undefined
}

/** Assert a head is shaped like a `ChainHead`. */
function assertHead(head: ChainHead, field: string): void {
  if (!Number.isSafeInteger(head.seq) || head.seq < 1) {
    throw new AuditCheckpointError(`${field}.seq must be a positive safe integer`)
  }
  if (!/^[0-9a-f]{64}$/.test(head.hash)) {
    throw new AuditCheckpointError(`${field}.hash must be 64 lowercase hex characters`)
  }
}

/** Assert a genesis hash. */
function assertGenesis(genesis: string): void {
  if (!/^[0-9a-f]{64}$/.test(genesis)) {
    throw new AuditCheckpointError('genesis must be 64 lowercase hex characters')
  }
}

/** Require a non-empty string. */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AuditCheckpointError(`checkpoint \`${field}\` must be a non-empty string`)
  }
  return value
}

/** Require a positive safe integer. */
function requireSeq(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new AuditCheckpointError(`checkpoint \`${field}\` must be a positive integer`)
  }
  return value
}

/** Require a 64-character lowercase hex hash. */
function requireHash(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new AuditCheckpointError(`checkpoint \`${field}\` must be 64 lowercase hex characters`)
  }
  return value
}
