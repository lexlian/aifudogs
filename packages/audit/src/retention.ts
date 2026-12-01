// SPDX-License-Identifier: Apache-2.0
/**
 * Anchor retention and the incident hold.
 *
 * Anchors are the integrity spine: at one per 1,000 records there are ~290 for
 * a 290k-record log, so the **default is to never prune them**. Two rules make
 * an explicit prune safe:
 *
 * 1. **Whole-anchor only, and only when the records are gone.** An anchor whose
 *    records still exist is never removed. Record deletion belongs to period
 *    rotation; this module takes a `recordsStillExist` predicate so it
 *    makes no filesystem assumption of its own.
 * 2. **A plain gap fails loudly.** `verifyCheckpointLog`'s `linkReason`
 *    (`checkpoint.ts`) requires the next anchor's `prev` to name the *immediately*
 *    previous anchor's head. Deleting a middle range leaves a dangling link. The
 *    only acceptable prune re-anchors each removed range with a **new signed
 *    spine checkpoint** that re-signs the last removed head and points its `prev`
 *    at the last anchor kept before the range. The verifier then "accepts the
 *    gap explicitly" because the signed spine is the bridge; without one this
 *    module throws instead of emitting a log that cannot verify.
 *
 * The hold mirrors S3 Object Lock / a legal hold: it has no expiry and blocks
 * every prune until it is explicitly removed. Retention and hold changes are
 * returned as an {@link AuditEvent} payload for the composition root to emit,
 * so the control itself is auditable — degrade visibly, never silently.
 *
 * Everything here is pure: the clock, the record-presence check, the spine
 * builder and the anchor store are injected. No file is read or written here.
 */

import { checkpointPayload, verifyCheckpointLog } from './checkpoint.ts'
import type { AuditCheckpoint, CheckpointLogResult, CheckpointVerifier } from './checkpoint.ts'
import type { AnchorStore } from './anchor.ts'
import type { ChainHead } from './chain.ts'
import type { AuditEvent } from './mode.ts'

/** The `AuditEvent.type` the composition root should use for retention events. */
export const ANCHOR_RETENTION_EVENT_TYPE = 'audit.retention'

/** Days in milliseconds, for the time-based retention comparison. */
const DAY_MS = 24 * 60 * 60 * 1000

/** The actor recorded when no actor is injected. */
const DEFAULT_ACTOR = 'system:audit-retention'

/** Why a retention operation refused to proceed. */
export type RetentionFailure =
  /** A non-negative, finite retention period was required. */
  | 'invalid-retention-days'
  /** A hold is active; pruning is forbidden until it is explicitly removed. */
  | 'hold-active'
  /** The existing anchor log does not link; building on it would hide tampering. */
  | 'unverifiable-log'
  /** A pruned range was requested without a signed spine re-anchor. */
  | 'spine-missing'
  /** The spine does not re-sign the range boundary it must bridge. */
  | 'spine-invalid'
  /** The spine is not a signed checkpoint (`alg`/`kid`/`signature`). */
  | 'spine-unsigned'
  /** The spine's signature did not verify with the injected verifier. */
  | 'spine-signature'
  /** A verification key is still referenced by a retained anchor. */
  | 'key-still-referenced'
  /** The proposed key set is missing a kid referenced by a retained anchor. */
  | 'incomplete-verify-keys'

/** Raised when a retention operation cannot be completed safely. */
export class RetentionError extends Error {
  /** The machine-readable cause. */
  readonly reason: RetentionFailure

  /**
   * @param reason - the machine-readable cause.
   * @param message - the human-readable explanation.
   */
  constructor(reason: RetentionFailure, message: string) {
    super(message)
    this.name = 'RetentionError'
    this.reason = reason
  }
}

/** Time-based retention plus an incident hold with no expiry. */
export interface RetentionPolicy {
  /**
   * Days to keep anchors. `0` means **unbounded** — never time-prune. Anchors
   * are tiny, so this is the default.
   */
  readonly retentionDays: number
  /** Incident hold; blocks all pruning until explicitly removed. */
  readonly hold: boolean
}

/** The safe default: anchors are never pruned and no hold is engaged. */
export const DEFAULT_RETENTION: RetentionPolicy = { retentionDays: 0, hold: false }

/** Persistable retention/hold state, so a hold change carries its provenance. */
export interface RetentionState {
  /** The policy in force. */
  readonly policy: RetentionPolicy
  /** When the hold was engaged, ISO-8601; present exactly while `hold` is true. */
  readonly holdSince?: string
  /** Why the hold was engaged, when recorded. */
  readonly holdReason?: string
}

/** The initial state before any retention change. */
export const DEFAULT_RETENTION_STATE: RetentionState = { policy: DEFAULT_RETENTION }

/** The action a retention event reports. */
export type RetentionAction =
  | 'prune'
  | 'hold.engage'
  | 'hold.release'
  | 'policy.change'
  | 'key.removal-refused'

/**
 * The structured payload behind a retention audit event. The composition root
 * can emit it with {@link retentionAuditEvent}, or record its fields directly.
 */
export interface RetentionReport {
  /** What happened. */
  readonly action: RetentionAction
  /** The audit chain the anchors belong to. */
  readonly chainId: string
  /** When the decision was made, ISO-8601 (from the injected clock). */
  readonly at: string
  /** The retention period in force. */
  readonly retentionDays: number
  /** Whether the hold was in force. */
  readonly hold: boolean
  /** Anchor count before the operation. */
  readonly anchorsBefore: number
  /** Anchor count after the operation. */
  readonly anchorsAfter: number
  /** Head sequences of the anchors removed. */
  readonly prunedSeqs: readonly number[]
  /** True when one or more gaps were explicitly re-anchored with a signed spine. */
  readonly gapReanchored: boolean
  /** `kid`s of the signed spines written, when any. */
  readonly spineKids: readonly string[]
  /** `kid`s still referenced by retained anchors. */
  readonly kidRefs: readonly string[]
  /** `kid`s no longer referenced and safe to drop from the verifier key set. */
  readonly releasedKids: readonly string[]
  /** Context for a refusal or a no-op, when useful. */
  readonly reason?: string
}

/**
 * Build the auditable `AuditEvent` for a retention report.
 * @param report - the structured decision.
 * @param actor - who made the change; defaults to the retention subsystem.
 * @returns the event to hand to the gateway's audit sink.
 */
export function retentionAuditEvent(report: RetentionReport, actor: string = DEFAULT_ACTOR): AuditEvent {
  const { reason, ...rest } = report
  return {
    type: ANCHOR_RETENTION_EVENT_TYPE,
    actor,
    action: report.action,
    target: report.chainId,
    outcome: report.action === 'key.removal-refused' ? 'deny' : 'allow',
    metadata: {
      ...rest,
      ...(reason === undefined ? {} : { reason }),
    },
  }
}

/** What {@link changeRetention} produced. */
export interface RetentionChange {
  /** The state to persist. */
  readonly state: RetentionState
  /** The audit event describing the change. */
  readonly event: AuditEvent
  /** False when the request did not change either policy field. */
  readonly changed: boolean
}

/**
 * Apply an auditable retention/hold change.
 *
 * Engaging a hold records when and why it started; releasing it drops that
 * provenance. Either transition emits an event, so a hold cannot be engaged or
 * removed without leaving evidence.
 * @param current - the persisted state.
 * @param change - the fields to replace and an optional reason.
 * @param now - the change time; injected so tests are deterministic.
 * @param actor - who made the change.
 * @returns the new state and the event to emit.
 * @throws RetentionError - when the resulting policy is invalid.
 */
export function changeRetention(
  current: RetentionState,
  change: {
    readonly retentionDays?: number
    readonly hold?: boolean
    readonly reason?: string
    readonly chainId?: string
  },
  now: Date,
  actor: string = DEFAULT_ACTOR,
): RetentionChange {
  const policy: RetentionPolicy = {
    retentionDays: change.retentionDays ?? current.policy.retentionDays,
    hold: change.hold ?? current.policy.hold,
  }
  assertPolicy(policy)
  const at = now.toISOString()
  const engaging = policy.hold && !current.policy.hold
  const releasing = !policy.hold && current.policy.hold

  let state: RetentionState
  if (engaging) {
    state = {
      policy,
      holdSince: at,
      ...(change.reason === undefined ? {} : { holdReason: change.reason }),
    }
  } else if (releasing) {
    state = { policy }
  } else {
    state = { ...current, policy }
  }

  const action: RetentionAction = engaging
    ? 'hold.engage'
    : releasing
      ? 'hold.release'
      : 'policy.change'
  const report: RetentionReport = {
    action,
    chainId: change.chainId ?? 'audit-retention',
    at,
    retentionDays: policy.retentionDays,
    hold: policy.hold,
    anchorsBefore: 0,
    anchorsAfter: 0,
    prunedSeqs: [],
    gapReanchored: false,
    spineKids: [],
    kidRefs: [],
    releasedKids: [],
    ...(change.reason === undefined ? {} : { reason: change.reason }),
  }
  return {
    state,
    event: retentionAuditEvent(report, actor),
    changed:
      policy.retentionDays !== current.policy.retentionDays ||
      policy.hold !== current.policy.hold,
  }
}

/** The `kid`s named by signed anchors in the given set. */
export function referencedKids(anchors: readonly AuditCheckpoint[]): string[] {
  const kids = new Set<string>()
  for (const anchor of anchors) {
    if (anchor.kid !== undefined) kids.add(anchor.kid)
  }
  return [...kids]
}

/**
 * Refuse to drop verification keys that retained anchors still reference.
 * @param anchors - the anchors that will remain after a prune.
 * @param kidsToRemove - the key identities a caller proposes to remove.
 * @throws RetentionError - when any proposed kid is still referenced.
 */
export function refuseKeyRemoval(
  anchors: readonly AuditCheckpoint[],
  kidsToRemove: readonly string[],
): void {
  const referenced = new Set(referencedKids(anchors))
  for (const kid of kidsToRemove) {
    if (referenced.has(kid)) {
      throw new RetentionError(
        'key-still-referenced',
        `cannot remove verification key \`${kid}\`: a retained anchor still references it`,
      )
    }
  }
}

/** A verification public key, keyed by the `kid` checkpoints name. */
export interface VerifyKey {
  /** The key identity written into `checkpoint.kid`. */
  readonly kid: string
  /** The SPKI PEM public key. */
  readonly publicKey: string
}

/**
 * Assert that the proposed post-removal key set can still verify every retained
 * anchor. Call this with the key set after a removal: an incomplete set throws,
 * which is how a drop is refused (Sigstore/TUF key-rotation failure mode).
 * @param anchors - the anchors that will remain after a prune.
 * @param verifyKeys - the proposed verification keys.
 * @throws RetentionError - when a referenced kid has no key.
 */
export function assertVerifyKeyRetention(
  anchors: readonly AuditCheckpoint[],
  verifyKeys: readonly VerifyKey[],
): void {
  const available = new Set(verifyKeys.map(key => key.kid))
  for (const kid of referencedKids(anchors)) {
    if (!available.has(kid)) {
      throw new RetentionError(
        'incomplete-verify-keys',
        `retained anchors reference \`${kid}\` but no verification key holds it`,
      )
    }
  }
}

/** The boundary a signed spine must bridge. */
export interface SpineRequest {
  /** The chain being pruned. */
  readonly chainId: string
  /** The producer identity copied onto the spine. */
  readonly ledgerId: string
  /** The genesis hash copied onto the spine. */
  readonly genesis: string
  /** The head of the last kept anchor before the range; absent for a prefix prune. */
  readonly before: ChainHead | undefined
  /** The last anchor removed; the spine re-signs its `(seq, hash)`. */
  readonly lastPruned: AuditCheckpoint
  /** The first kept anchor after the range; its `prev` must match the spine. */
  readonly after: AuditCheckpoint
  /** The time to publish the spine at (the injected evaluation time). */
  readonly now: Date
  /** The kid of the last removed anchor, when it named one. */
  readonly kid: string | undefined
}

/** Builds the signed spine for a pruned range; supplied by the composition root. */
export type CreateSpine = (request: SpineRequest) => AuditCheckpoint

/** Options for the pure {@link pruneAnchors} planner. */
export interface PruneAnchorsOptions {
  /** The chain's anchors, oldest first. */
  readonly anchors: readonly AuditCheckpoint[]
  /** The chain id; defaults to the first anchor's. */
  readonly chainId?: string
  /** The retention policy; defaults to {@link DEFAULT_RETENTION} (never prune). */
  readonly policy?: RetentionPolicy
  /**
   * True when an anchor's records still exist in the durable log. Anchors are
   * only pruned when this is false; the default assumes every record exists.
   */
  readonly recordsStillExist?: (anchor: AuditCheckpoint) => boolean
  /** Builds the signed spine for each pruned range. Required when a range is removed. */
  readonly createSpine?: CreateSpine
  /** Verifies a spine's signature, when supplied. */
  readonly verifier?: CheckpointVerifier
  /** Injected evaluation time. */
  readonly now?: Date
  /** Injected clock, used only when `now` is absent. */
  readonly clock?: () => Date
  /** The actor recorded in the emitted event. */
  readonly actor?: string
}

/** The result of a retention evaluation. Nothing is written by this module. */
export interface PrunePlan {
  /** The chain id. */
  readonly chainId: string
  /** When the evaluation ran, ISO-8601. */
  readonly at: string
  /** The anchors to retain, in order, with any signed spines inserted. */
  readonly keep: readonly AuditCheckpoint[]
  /** The anchors removed. */
  readonly pruned: readonly AuditCheckpoint[]
  /** The signed spines written in place of the pruned ranges. */
  readonly spines: readonly AuditCheckpoint[]
  /** True when at least one gap was explicitly re-anchored. */
  readonly gapReanchored: boolean
  /** True when {@link verifyCheckpointLog} accepts the resulting log. */
  readonly verifiable: boolean
  /** The verifier's result on the resulting log. */
  readonly logResult: CheckpointLogResult
  /** `kid`s still referenced by the retained anchors. */
  readonly referencedKids: readonly string[]
  /** `kid`s no longer referenced and safe to drop. */
  readonly releasedKids: readonly string[]
  /** The structured report for the audit trail. */
  readonly report: RetentionReport
  /** The event the composition root should emit. */
  readonly event: AuditEvent
}

/**
 * Evaluate anchor retention. Pure: reads only its arguments.
 *
 * With the default policy nothing is pruned. With a hold active nothing is
 * pruned. An explicit prune that removes a middle range requires a
 * `createSpine` callback producing a signed re-anchor; without one (or with an
 * invalid one) this throws rather than returning a log that cannot verify.
 * @param options - the anchors, policy and injected collaborators.
 * @returns the anchors to keep, the ones removed, and the audit payload.
 * @throws RetentionError - on an invalid policy, a broken input log, a missing
 *   or invalid spine, or an unverifiable re-anchored log.
 */
export function pruneAnchors(options: PruneAnchorsOptions): PrunePlan {
  const policy = options.policy ?? DEFAULT_RETENTION
  assertPolicy(policy)
  const now = options.now ?? options.clock?.() ?? new Date()
  const anchors = options.anchors
  const chainId = options.chainId ?? anchors[0]?.chainId ?? 'audit-retention'
  const actor = options.actor ?? DEFAULT_ACTOR

  const input = verifyCheckpointLog(anchors)
  if (!input.valid) {
    throw new RetentionError(
      'unverifiable-log',
      `the anchor log for \`${chainId}\` is already broken at ${input.brokenAt} (${input.reason})`,
    )
  }

  const beforeKids = referencedKids(anchors)
  const stillExist = options.recordsStillExist ?? (() => true)
  const prunedIndexes: number[] = []
  if (!policy.hold && policy.retentionDays > 0) {
    const cutoff = now.getTime() - policy.retentionDays * DAY_MS
    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i]!
      // The newest anchor is the rollback defence; keep it unconditionally.
      if (i === anchors.length - 1) continue
      if (Date.parse(anchor.at) > cutoff) continue
      if (stillExist(anchor)) continue
      prunedIndexes.push(i)
    }
  }

  const ranges = contiguousRanges(prunedIndexes)
  const keep: AuditCheckpoint[] = []
  const spines: AuditCheckpoint[] = []
  const pruned: AuditCheckpoint[] = []
  let cursor = 0
  for (const range of ranges) {
    for (; cursor < range.start; cursor++) keep.push(anchors[cursor]!)
    const before: ChainHead | undefined =
      range.start > 0 ? headOf(anchors[range.start - 1]!) : undefined
    const lastPruned = anchors[range.end]!
    const after = anchors[range.end + 1]!
    if (options.createSpine === undefined) {
      throw new RetentionError(
        'spine-missing',
        `pruning anchor ${lastPruned.seq} on \`${chainId}\` needs a signed spine re-anchor; a plain gap fails verification`,
      )
    }
    const request: SpineRequest = {
      chainId,
      ledgerId: lastPruned.ledgerId,
      genesis: lastPruned.genesis,
      before,
      lastPruned,
      after,
      now,
      kid: lastPruned.kid,
    }
    const spine = options.createSpine(request)
    assertSpine(spine, request, options.verifier)
    spines.push(spine)
    keep.push(spine)
    for (let i = range.start; i <= range.end; i++) pruned.push(anchors[i]!)
    cursor = range.end + 1
  }
  for (; cursor < anchors.length; cursor++) keep.push(anchors[cursor]!)

  const logResult = verifyCheckpointLog(keep)
  if (!logResult.valid) {
    throw new RetentionError(
      'unverifiable-log',
      `the re-anchored log for \`${chainId}\` is broken at ${logResult.brokenAt} (${logResult.reason})`,
    )
  }

  const kidRefs = referencedKids(keep)
  const kidRefSet = new Set(kidRefs)
  const releasedKids = beforeKids.filter(kid => !kidRefSet.has(kid))
  const report: RetentionReport = {
    action: 'prune',
    chainId,
    at: now.toISOString(),
    retentionDays: policy.retentionDays,
    hold: policy.hold,
    anchorsBefore: anchors.length,
    anchorsAfter: keep.length,
    prunedSeqs: pruned.map(anchor => anchor.seq),
    gapReanchored: spines.length > 0,
    spineKids: spines.map(spine => spine.kid!).filter(kid => kid.length > 0),
    kidRefs,
    releasedKids,
    ...(policy.hold
      ? { reason: 'hold active; pruning skipped until it is explicitly removed' }
      : policy.retentionDays === 0
        ? { reason: 'retention is unbounded; anchors are never pruned by default' }
        : {}),
  }
  return {
    chainId,
    at: report.at,
    keep,
    pruned,
    spines,
    gapReanchored: spines.length > 0,
    verifiable: logResult.valid,
    logResult,
    referencedKids: kidRefs,
    releasedKids,
    report,
    event: retentionAuditEvent(report, actor),
  }
}

/** Options for {@link pruneAnchorsFromStore}. */
export interface PruneFromStoreOptions extends Omit<PruneAnchorsOptions, 'anchors'> {
  /** The injected anchor store; no filesystem path is assumed here. */
  readonly anchorStore: Pick<AnchorStore, 'read'>
  /** The chain whose anchors to read. */
  readonly chainId: string
}

/**
 * Read anchors from an injected store and evaluate retention. The store is only
 * read; applying the returned `keep` set is the composition root's job.
 * @param options - the store, chain and the same options as {@link pruneAnchors}.
 * @returns the prune plan.
 */
export async function pruneAnchorsFromStore(options: PruneFromStoreOptions): Promise<PrunePlan> {
  const anchors = await options.anchorStore.read(options.chainId)
  return pruneAnchors({ ...options, anchors })
}

/** Validate the shape of a policy before acting on it. */
function assertPolicy(policy: RetentionPolicy): void {
  if (!Number.isFinite(policy.retentionDays) || policy.retentionDays < 0) {
    throw new RetentionError(
      'invalid-retention-days',
      'retentionDays must be a non-negative finite number (0 means unbounded)',
    )
  }
}

/** The head a chain anchor names. */
function headOf(anchor: AuditCheckpoint): ChainHead {
  return { seq: anchor.seq, hash: anchor.hash }
}

/** Group sorted indexes into maximal contiguous ranges. */
function contiguousRanges(indexes: readonly number[]): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  for (const index of indexes) {
    const last = ranges[ranges.length - 1]
    if (last !== undefined && index === last.end + 1) last.end = index
    else ranges.push({ start: index, end: index })
  }
  return ranges
}

/** A spine must be signed and bridge exactly the range it replaces. */
function assertSpine(
  spine: AuditCheckpoint,
  request: SpineRequest,
  verifier: CheckpointVerifier | undefined,
): void {
  if (spine.signature === undefined || spine.alg === undefined || spine.kid === undefined) {
    throw new RetentionError('spine-unsigned', 'a spine re-anchor must be a signed checkpoint (AP8)')
  }
  if (
    spine.seq !== request.lastPruned.seq ||
    spine.hash !== request.lastPruned.hash ||
    spine.chainId !== request.chainId ||
    spine.ledgerId !== request.ledgerId ||
    spine.genesis !== request.genesis
  ) {
    throw new RetentionError(
      'spine-invalid',
      `the spine must re-sign anchor ${request.lastPruned.seq} on \`${request.chainId}\``,
    )
  }
  if (request.before === undefined) {
    if (spine.prev !== undefined) {
      throw new RetentionError('spine-invalid', 'a prefix spine must not claim a previous anchor')
    }
  } else if (
    spine.prev === undefined ||
    spine.prev.seq !== request.before.seq ||
    spine.prev.hash !== request.before.hash
  ) {
    throw new RetentionError(
      'spine-invalid',
      `the spine's \`prev\` must name the last kept anchor (${request.before.seq})`,
    )
  }
  if (
    verifier !== undefined &&
    !verifier.verify(checkpointPayload(spine), spine.signature, spine.kid)
  ) {
    throw new RetentionError('spine-signature', `the spine signed by \`${spine.kid}\` does not verify`)
  }
}
