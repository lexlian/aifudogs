// SPDX-License-Identifier: Apache-2.0
/**
 * The anchor store and the verifier's high-water mark (D58).
 *
 * Two small pieces of state make the checkpoint control operable:
 *
 * - **The anchor store** holds the published checkpoints *separately from the
 *   ledger*. It is append-only and never rewritten; a
 *   `closed` chain keeps its final anchor. The shipped store uses an NDJSON file; a
 *   database table or an object store is the same interface later (D43).
 * - **The high-water mark** records the highest head a verifier has accepted,
 *   per chain. It is what turns "the newest anchor I can find" into "the
 *   newest anchor that cannot be older than what I already verified": an
 *   attacker who truncates the ledger *and* deletes the newest anchor still
 *   has to explain a lower head than the verifier remembers. The `prev` chain
 *   alone cannot do this, because the attacker also deletes the checkpoint that
 *   names the deleted one.
 *
 * Both are deliberately per-chain maps, not one global counter: two shards or
 * two producers verify independently.
 */

import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { canonicalJson } from './canonical.ts'
import { parseCheckpoint, trustedHeadFromCheckpoint, verifyCheckpointLog } from './checkpoint.ts'
import type { AuditCheckpoint, CheckpointVerifier, UntrustedCheckpointReason } from './checkpoint.ts'
import { AuditSigningError, CheckpointKeyring } from './signing.ts'
import type { ChainHead } from './chain.ts'

/** A store that holds published checkpoints, separate from the ledger. */
export interface AnchorStore {
  /**
   * Append one anchor. Append-only: a checkpoint is never rewritten.
   * @param checkpoint - the published checkpoint.
   */
  append(checkpoint: AuditCheckpoint): Promise<void>
  /**
   * Read a chain's anchors, oldest first.
   * @param chainId - the chain.
   * @returns the anchors.
   */
  read(chainId: string): Promise<AuditCheckpoint[]>
  /**
   * The newest anchor for a chain.
   * @param chainId - the chain.
   * @returns the anchor, or `undefined` when none is published.
   */
  latest(chainId: string): Promise<AuditCheckpoint | undefined>
}

/**
 * An append-only NDJSON anchor log.
 *
 * One canonical-JSON checkpoint per line, in publication order. Reading parses
 * every line through {@link parseCheckpoint}, so a hand-edited anchor fails
 * where it is read rather than becoming a quiet comparison.
 */
export class JsonlAnchorStore implements AnchorStore {
  private readonly path: string

  /**
   * @param path - the log file. The parent directory is created on first use.
   */
  constructor(path: string) {
    this.path = path
  }

  /**
   * Append one anchor.
   * @param checkpoint - the published checkpoint.
   */
  async append(checkpoint: AuditCheckpoint): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true })
    await appendFile(this.path, `${canonicalJson(checkpoint)}\n`)
  }

  /**
   * Read a chain's anchors, oldest first.
   * @param chainId - the chain.
   * @returns the anchors.
   * @throws AuditCheckpointError - when a line is not a valid checkpoint.
   */
  async read(chainId: string): Promise<AuditCheckpoint[]> {
    const anchors: AuditCheckpoint[] = []
    for (const checkpoint of await this.readAll()) {
      if (checkpoint.chainId === chainId) anchors.push(checkpoint)
    }
    return anchors
  }

  /**
   * The newest anchor for a chain.
   * @param chainId - the chain.
   * @returns the anchor, or `undefined` when none is published.
   */
  async latest(chainId: string): Promise<AuditCheckpoint | undefined> {
    let latest: AuditCheckpoint | undefined
    for (const checkpoint of await this.readAll()) {
      if (checkpoint.chainId !== chainId) continue
      if (latest === undefined || checkpoint.seq > latest.seq) latest = checkpoint
    }
    return latest
  }

  /** Every anchor in the log, oldest first. */
  private async readAll(): Promise<AuditCheckpoint[]> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const anchors: AuditCheckpoint[] = []
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      anchors.push(parseCheckpoint(JSON.parse(line)))
    }
    return anchors
  }
}

/** What observing a head did to the high-water mark. */
export type HighWaterMarkOutcome =
  /** The mark advanced to a newer head. */
  | 'advanced'
  /** The head is the one already recorded. */
  | 'unchanged'
  /** The head is older than the recorded one — a rollback. */
  | 'rollback'
  /** The sequence repeats with a different hash — a forked chain. */
  | 'fork'

/** The highest head a verifier has accepted, per chain. */
export interface HighWaterMark {
  /**
   * The recorded head for a chain.
   * @param chainId - the chain.
   * @returns the head, or `undefined` when nothing was verified yet.
   */
  read(chainId: string): Promise<ChainHead | undefined>
  /**
   * Record a verified head, unless it goes backwards.
   *
   * Only `advanced` and `unchanged` are persisted; `rollback` and `fork` leave
   * the mark untouched so the caller can fail without losing the evidence of
   * where the chain had reached (D58).
   * @param chainId - the chain.
   * @param head - the head that verified.
   * @returns what the observation did.
   */
  observe(chainId: string, head: ChainHead): Promise<HighWaterMarkOutcome>
}

/**
 * A high-water mark persisted as one JSON object, keyed by chain.
 *
 * Writes go through a temporary file and a rename, so a crash cannot leave a
 * half-written mark. The file is small by construction — one head per chain.
 *
 * **Single writer.** `observe` is a read-modify-write; two verifiers racing on
 * the same file can lose an advance (never gain one, because only a higher head
 * is written). Run one verifier per chain; the control-plane
 * database serializes the update when this moves behind the storage purpose
 * (D43).
 */
export class FileHighWaterMark implements HighWaterMark {
  private readonly path: string

  /**
   * @param path - the JSON file. The parent directory is created on first write.
   */
  constructor(path: string) {
    this.path = path
  }

  /**
   * The recorded head for a chain.
   * @param chainId - the chain.
   * @returns the head, or `undefined` when nothing was verified yet.
   */
  async read(chainId: string): Promise<ChainHead | undefined> {
    return (await this.readAll())[chainId]
  }

  /**
   * Record a verified head, unless it goes backwards.
   * @param chainId - the chain.
   * @param head - the head that verified.
   * @returns what the observation did.
   */
  async observe(chainId: string, head: ChainHead): Promise<HighWaterMarkOutcome> {
    const marks = await this.readAll()
    const current = marks[chainId]
    const outcome = compare(current, head)
    if (outcome === 'advanced') {
      marks[chainId] = { seq: head.seq, hash: head.hash }
      await mkdir(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.${process.pid}.tmp`
      await writeFile(temporary, `${canonicalJson(marks)}\n`)
      await rename(temporary, this.path)
    }
    return outcome
  }

  /** The whole map, or an empty one when the file does not exist yet. */
  private async readAll(): Promise<Record<string, ChainHead>> {
    let text: string
    try {
      text = await readFile(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    if (text.trim().length === 0) return {}
    const parsed = JSON.parse(text) as Record<string, unknown>
    const marks: Record<string, ChainHead> = {}
    for (const [chainId, value] of Object.entries(parsed)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error(`the high-water mark for \`${chainId}\` is not a head`)
      }
      const raw = value as Record<string, unknown>
      if (!Number.isSafeInteger(raw.seq) || typeof raw.hash !== 'string' || !/^[0-9a-f]{64}$/.test(raw.hash)) {
        throw new Error(`the high-water mark for \`${chainId}\` is malformed`)
      }
      marks[chainId] = { seq: raw.seq as number, hash: raw.hash }
    }
    return marks
  }
}

/** Classify a candidate head against the recorded one. */
function compare(current: ChainHead | undefined, next: ChainHead): HighWaterMarkOutcome {
  if (current === undefined) return 'advanced'
  if (next.seq > current.seq) return 'advanced'
  if (next.seq < current.seq) return 'rollback'
  return next.hash === current.hash ? 'unchanged' : 'fork'
}

/** Why the startup verifier could not establish a trusted prefix. */
export type TrustedAnchorReason =
  | UntrustedCheckpointReason
  /** The anchor log has a rollback, fork, genesis change or broken `prev` link. */
  | 'anchor-log'
  /** `latest()` and the verified log disagree about the newest anchor. */
  | 'store-inconsistent'
  /** The anchor is older than what a previous verifier already accepted. */
  | 'high-water-rollback'
  /** The anchor has the same seq as the recorded head but a different hash. */
  | 'high-water-fork'

/** Inputs to the startup trusted-head derivation. */
export interface LoadTrustedAnchorOptions {
  /** The anchor log, separate from the ledger. */
  readonly store: AnchorStore
  /** The verifier's persisted high-water mark, for rollback detection. */
  readonly highWaterMark: HighWaterMark
  /** The chain whose anchors are being loaded. */
  readonly chainId: string
  /** The producer identity the anchor must name. */
  readonly ledgerId: string
  /** The chain's genesis; defaults to the standard genesis hash. */
  readonly genesis?: string
  /** The `checkpoint.verifyKeys` keyring; required for a signed anchor. */
  readonly verifier?: CheckpointVerifier
}

/** What the startup trusted-head derivation found. */
export interface TrustedAnchorResult {
  /** The latest verified signed checkpoint, or `undefined` to walk from genesis. */
  readonly checkpoint: AuditCheckpoint | undefined
  /** `VerifyOptions.start` on success; `undefined` means full verification. */
  readonly start: ChainHead | undefined
  /** All anchors read for this chain, for the coverage check. */
  readonly anchors: readonly AuditCheckpoint[]
  /** Why the fast path is unavailable, when it is. */
  readonly reason?: TrustedAnchorReason
  /** A loggable explanation of the refusal. */
  readonly detail?: string
}

/**
 * Establish the trusted prefix at startup.
 *
 * ```
 * read anchors → verifyCheckpointLog → store.latest()
 *   → verify signature + identities → high-water mark
 *   → VerifyOptions.start
 * ```
 *
 * Every step is fail-closed: an invalid log, a store disagreement, an
 * unverifiable signature, or a rollback against the high-water mark returns
 * `start: undefined` with a reason so the caller does a full walk and emits a
 * visible diagnostic — it never silently trusts an anchor. Only after the
 * signature verifies does the high-water mark advance, so an attacker cannot
 * move the recorded head with a forged checkpoint.
 *
 * `verifyCheckpointLog` verifies the `prev` linkage and increasing sequence;
 * the high-water mark covers the case where the attacker also deletes the
 * newest anchor (linkage alone cannot see a shorter, self-consistent log).
 * @param options - the anchor store, high-water mark, identities, and keyring.
 * @returns the trusted head and anchors, or a reason to fall back.
 */
export async function loadTrustedAnchor(options: LoadTrustedAnchorOptions): Promise<TrustedAnchorResult> {
  const anchors = await options.store.read(options.chainId)
  const refuse = (
    reason: TrustedAnchorReason,
    detail: string,
  ): TrustedAnchorResult => ({ checkpoint: undefined, start: undefined, anchors, reason, detail })

  // The store's own notion of "latest" is the candidate trust root; the log is
  // read separately so prev-linkage and rollback can be verified across it.
  const latest = await options.store.latest(options.chainId)
  if (latest === undefined) {
    return refuse('no-anchor', `no checkpoint has been published for chain ${options.chainId}`)
  }

  const log = verifyCheckpointLog(anchors)
  if (!log.valid) {
    return refuse('anchor-log', `${log.reason ?? 'invalid'} at anchor ${log.brokenAt ?? '?'}`)
  }
  if (log.head === null || log.head.seq !== latest.seq || log.head.hash !== latest.hash) {
    return refuse('store-inconsistent', `latest anchor ${latest.seq} disagrees with the verified log head`)
  }

  const trusted = trustedHeadFromCheckpoint(latest, {
    chainId: options.chainId,
    ledgerId: options.ledgerId,
    ...(options.genesis === undefined ? {} : { genesis: options.genesis }),
    ...(options.verifier === undefined ? {} : { verifier: options.verifier }),
  })
  if (!trusted.trusted || trusted.start === undefined) {
    return refuse(trusted.reason ?? 'no-verifier', trusted.detail ?? 'the anchor could not be verified')
  }

  // Observe only a verified head. A lower or forked anchor must not erase the
  // evidence of where the chain had already reached.
  const outcome = await options.highWaterMark.observe(options.chainId, trusted.start)
  if (outcome === 'rollback') {
    return refuse('high-water-rollback', `anchor ${latest.seq} is older than the recorded high-water mark`)
  }
  if (outcome === 'fork') {
    return refuse('high-water-fork', `anchor ${latest.seq} forks the recorded high-water mark`)
  }

  return { checkpoint: latest, start: trusted.start, anchors }
}

/**
 * Build the startup checkpoint verifier from the `checkpoint.verifyKeys` map.
 *
 * **Config contract for the integration wave:** `audit.checkpoint.verifyKeys`
 * is a mapping of `kid` → path to an Ed25519 **SPKI PEM** public key, e.g.
 * `{ audit-local: config/local/audit-public.pem }`. `cli/src/config.ts`
 * owns path resolution and `readFileSync`, and passes the resulting
 * `Record<kid, PEM text>` here so the trust-domain separation is explicit:
 * audit keys are never the registry's signing key. Multiple kids are allowed
 * so a verifier can keep accepting anchors written before a key rotation.
 *
 * An absent or empty map returns `undefined` (no trust root): the caller then
 * falls back to a full walk with a diagnostic rather than trusting an anchor
 * it cannot verify. A malformed PEM, an empty `kid`, or a duplicate `kid` is a
 * loud `AuditSigningError` at startup.
 * @param verifyKeys - `kid` → SPKI PEM text, already read by config.ts.
 * @returns the keyring, or `undefined` when no keys were configured.
 */
export function keyringFromVerifyKeys(
  verifyKeys: Readonly<Record<string, string>> | undefined,
): CheckpointKeyring | undefined {
  if (verifyKeys === undefined) return undefined
  const entries = Object.entries(verifyKeys)
  if (entries.length === 0) return undefined
  const keys = entries.map(([kid, publicKey]) => {
    if (kid.length === 0) throw new AuditSigningError('a checkpoint verifyKeys entry needs a non-empty kid')
    if (typeof publicKey !== 'string' || publicKey.length === 0) {
      throw new AuditSigningError(`checkpoint verifyKeys[${kid}] must be an SPKI PEM public key`)
    }
    return { kid, publicKey }
  })
  return new CheckpointKeyring({ keys })
}
