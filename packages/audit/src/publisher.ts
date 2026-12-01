// SPDX-License-Identifier: Apache-2.0
/**
 * Checkpoint publication (D58).
 *
 * A chain detects modification, reordering and middle deletion on its own, but
 * not **tail truncation** — a shorter chain is still a valid chain. The
 * defence is an anchor the ledger cannot rewrite: a checkpoint naming the head,
 * signed, appended to a store next to the ledger.
 *
 * This module is the *policy* around {@link publishCheckpoint}: when to
 * publish, what the previous anchor was, and never publishing the same head
 * twice. The composition root owns the trigger points — D58 makes publication
 * on drain, chain close, rotation and before export **mandatory**, and those
 * calls are `publish(reason)`.
 *
 * Ordering matters: two appends in flight must not both see "enough records
 * since the last anchor" and publish two anchors for one head. Every
 * publication runs through one queue, and the decision is made *inside* it.
 */

import { publishCheckpoint } from './checkpoint.ts'
import type { AuditCheckpoint, CheckpointSigner } from './checkpoint.ts'
import type { AnchorStore } from './anchor.ts'
import type { AuditChain, AuditRecord, ChainHead } from './chain.ts'
import { GENESIS_HASH } from './chain.ts'

/** When a record count or an interval publishes without being asked. */
export interface CheckpointPolicy {
  /** Publish once this many records are unanchored; `0` disables it. Defaults to 1,000. */
  readonly everyRecords?: number
  /** Publish at most this often, in seconds; `0` disables it. Defaults to `0`. */
  readonly intervalSec?: number
}

/**
 * A second destination for the same signed checkpoint (Stage 1 external anchor).
 *
 * The primary {@link AnchorStore} lives next to the ledger, so a host-level
 * compromise can rewrite both. A witness is appended with **separate
 * credentials** — in Stage 1 the control plane's database — so the verifier
 * has an anchor the producer cannot silently rewrite. The port is deliberately
 * just `append`: the verifier reads its own projection, not this handle.
 */
export interface Witness {
  /**
   * Append one signed checkpoint. A rejection means the anchor is not durable.
   * @param checkpoint - the checkpoint already appended to the primary store.
   */
  append(checkpoint: AuditCheckpoint): Promise<void>
}

/** The options {@link AuditPublisher} takes. */
export interface AuditPublisherOptions {
  /** The chain to anchor. */
  readonly chain: AuditChain
  /** Where anchors are appended. */
  readonly store: AnchorStore
  /**
   * An optional second, independently-credentialed store. When it fails, the
   * publisher does **not** claim a durable anchor: `latest` does not
   * advance and `lastUndurableHead` names the refused head. Optional so a
   * standalone producer keeps working without a control plane.
   */
  readonly witness?: Witness
  /** The chain id the verifier asks for. */
  readonly chainId: string
  /** The producer identity recorded on each anchor. */
  readonly ledgerId: string
  /** The chain's genesis hash, when it was seeded. */
  readonly genesis?: string
  /** The signer; omitted only for an explicitly unsigned chain. */
  readonly signer?: CheckpointSigner
  /**
   * The last anchor published for this chain, restored by the composition root
   * on startup. Without it a fresh process writes an anchor with no `prev`,
   * breaking `verifyCheckpointLog` for every later restart.
   */
  readonly published?: AuditCheckpoint
  /** The automatic triggers; publication on drain/close is always available. */
  readonly policy?: CheckpointPolicy
  /** The clock; defaults to the wall clock. */
  readonly now?: () => Date
  /**
   * Durability guard: return `true` only when `head` is present in the
   * durable audit log. The in-memory chain advances before the sink's
   * `write` resolves and a fail-open sink can let a failed write through;
   * without this guard the publisher would anchor a head that is not on disk,
   * and a later trusted-prefix walk would skip the broken link. The
   * composition root should check the sink's durable tail, not the chain.
   * A throw, a rejection, or `false` all fail closed (no anchor).
   */
  readonly headIsDurable?: (head: ChainHead) => boolean | Promise<boolean>
  /**
   * Called when the durability guard refuses a head, so the degradation is
   * visible without a `console.log` on the request path.
   */
  readonly onUndurableHead?: (head: ChainHead) => void
}

/** The default count trigger (D58). */
export const DEFAULT_CHECKPOINT_EVERY_RECORDS = 1_000

/**
 * Publish signed checkpoints for one chain.
 *
 * Idempotent by head: asking twice about the same head appends one anchor, so
 * a drain after a count-triggered publication does not double-write.
 */
export class AuditPublisher {
  private readonly options: AuditPublisherOptions
  private readonly everyRecords: number
  private readonly intervalSec: number
  private published: AuditCheckpoint | undefined
  private lastAt = 0
  private queue: Promise<unknown> = Promise.resolve()
  private undurableHead: ChainHead | undefined
  /** A checkpoint already in the primary log, waiting for its witness. */
  private pendingWitness: { readonly checkpoint: AuditCheckpoint; readonly head: ChainHead; readonly at: Date } | undefined

  constructor(options: AuditPublisherOptions) {
    if (options.chainId.length === 0) throw new Error('a checkpoint publisher needs a chainId')
    if (options.ledgerId.length === 0) throw new Error('a checkpoint publisher needs a ledgerId')
    this.options = options
    this.everyRecords = options.policy?.everyRecords ?? DEFAULT_CHECKPOINT_EVERY_RECORDS
    this.intervalSec = options.policy?.intervalSec ?? 0
    if (!Number.isSafeInteger(this.everyRecords) || this.everyRecords < 0) {
      throw new Error('checkpoint.everyRecords must be a non-negative integer')
    }
    if (!Number.isFinite(this.intervalSec) || this.intervalSec < 0) {
      throw new Error('checkpoint.intervalSec must be a non-negative number')
    }
    const published = options.published
    if (published !== undefined) {
      if (published.chainId !== options.chainId || published.ledgerId !== options.ledgerId) {
        throw new Error('a resumed anchor must belong to this chain and ledger')
      }
      if (published.genesis !== (options.genesis ?? GENESIS_HASH)) {
        throw new Error('a resumed anchor must use this chain genesis')
      }
      this.published = published
      const at = Date.parse(published.at)
      this.lastAt = Number.isFinite(at) ? at : (options.now?.() ?? new Date()).getTime()
    } else {
      // The interval counts from construction: "at most every N seconds" must
      // not fire on the first record just because the clock is not zero.
      this.lastAt = (options.now?.() ?? new Date()).getTime()
    }
  }

  /** The newest anchor this publisher appended. */
  get latest(): AuditCheckpoint | undefined {
    return this.published
  }

  /**
   * The head the durability guard last refused, cleared on the next successful
   * publication. Expose this in `auditStatus` so a fail-open write cannot leave
   * a silently advanced anchor.
   */
  get lastUndurableHead(): ChainHead | undefined {
    return this.undurableHead
  }

  /** The unanchored record count. */
  get unanchored(): number {
    const head = this.options.chain.head()
    return head === null ? 0 : head.seq - (this.published?.seq ?? 0)
  }

  /** Serialize every publication decision and write. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  /**
   * Observe one appended record and publish when the policy says so.
   *
   * Returns immediately when nothing is due, so the audit phase pays for the
   * check and not for a lock on every request.
   * @param _record - the record just appended (the head is read from the chain).
   * @param head - the durable head to anchor, when the caller knows one. A
   *   deferred writer passes the last record it just wrote: the in-memory
   *   chain may be further ahead, and naming that head would fail
   *   `headIsDurable` and leave `lastUndurableHead` set for the process (D8).
   * @returns the checkpoint published, when one was.
   */
  async record(_record?: AuditRecord, head?: ChainHead): Promise<AuditCheckpoint | undefined> {
    return this.run(async () => {
      const target = head ?? this.options.chain.head()
      if (target === null) return undefined
      const countDue = this.everyRecords > 0 && target.seq - (this.published?.seq ?? 0) >= this.everyRecords
      const intervalDue = this.intervalSec > 0 && this.now() - this.lastAt >= this.intervalSec * 1_000
      if (!countDue && !intervalDue) return undefined
      return this.anchor(target)
    })
  }

  /**
   * Publish the current head now.
   *
   * The mandatory trigger points call this: drain, chain close, rotation, and
   * before an export. A head that is already anchored is a no-op, so a caller
   * never has to track what the policy did.
   * @param _reason - why, for the caller's log; not recorded on the anchor.
   * @param head - the head to anchor; defaults to the chain's current head. A
   *   rotation passes the last durable head, because the record that triggered
   *   it is still in the sink's queue and is not on disk yet.
   * @returns the checkpoint published, when one was.
   */
  async publish(_reason: string, head?: ChainHead): Promise<AuditCheckpoint | undefined> {
    return this.run(async () => {
      const target = head ?? this.options.chain.head()
      return target === null ? undefined : this.anchor(target)
    })
  }

  /** The clock reading. */
  private now(): number {
    return (this.options.now?.() ?? new Date()).getTime()
  }

  /** Append one anchor for a head, unless that head is already anchored. */
  private async anchor(head: ChainHead): Promise<AuditCheckpoint | undefined> {
    // A checkpoint stuck in the primary log keeps its place in the queue: retry
    // its witness before considering a newer head. Otherwise a recovery would
    // skip a seq and break `verifyCheckpointLog` for every later restart.
    if (this.pendingWitness !== undefined) {
      const pending = this.pendingWitness
      return this.witnessed(pending.head, pending.checkpoint, pending.at)
    }
    if (this.published !== undefined) {
      // Idempotent by head, and monotonic: a durable source that lost a tail
      // (a truncated ledger, or a tail drop in the deferred writer) can report
      // a head *behind* the last anchor. That head is already covered; asking
      // to anchor it again would violate `prev.seq < head.seq` and throw on
      // every drain and close. The witness still protects the newer anchor.
      if (head.seq <= this.published.seq) return undefined
    }
    // No cadence change: this only decides *whether* a due head may be named.
    if (this.options.headIsDurable !== undefined) {
      let durable = false
      try {
        durable = await this.options.headIsDurable(head)
      } catch {
        // A sink-read failure is not evidence of durability. Fail closed.
        durable = false
      }
      if (!durable) {
        this.undurableHead = head
        this.options.onUndurableHead?.(head)
        return undefined
      }
    }
    this.undurableHead = undefined
    const at = this.options.now?.() ?? new Date()
    const checkpoint = publishCheckpoint({
      chainId: this.options.chainId,
      ledgerId: this.options.ledgerId,
      head,
      at,
      ...(this.options.genesis === undefined ? {} : { genesis: this.options.genesis }),
      ...(this.published === undefined ? {} : { prev: { seq: this.published.seq, hash: this.published.hash } }),
      ...(this.options.signer === undefined ? {} : { signer: this.options.signer }),
    })
    await this.options.store.append(checkpoint)
    return this.witnessed(head, checkpoint, at)
  }

  /**
   * Fan the signed checkpoint out to the witness before claiming durability.
   *
   * A rejection leaves `published` untouched and names the head through the
   * existing undurable path, so a half-anchored checkpoint is visible rather
   * than a quiet success. The primary append is not retried on recovery —
   * the pending checkpoint is already in that append-only log.
   */
  private async witnessed(
    head: ChainHead,
    checkpoint: AuditCheckpoint,
    at: Date,
  ): Promise<AuditCheckpoint | undefined> {
    if (this.options.witness !== undefined) {
      try {
        await this.options.witness.append(checkpoint)
      } catch {
        this.pendingWitness = { checkpoint, head, at }
        this.undurableHead = head
        this.options.onUndurableHead?.(head)
        return undefined
      }
    }
    this.pendingWitness = undefined
    this.undurableHead = undefined
    this.published = checkpoint
    this.lastAt = at.getTime()
    return checkpoint
  }
}
