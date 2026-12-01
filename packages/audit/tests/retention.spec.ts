// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  Ed25519Signer,
  Ed25519Verifier,
  generateEd25519KeyPair,
  publishCheckpoint,
  verifyCheckpointLog,
} from '@aifudogs/gateway-audit'
import type { AnchorStore, AuditCheckpoint, CheckpointSigner } from '@aifudogs/gateway-audit'
import {
  ANCHOR_RETENTION_EVENT_TYPE,
  DEFAULT_RETENTION,
  DEFAULT_RETENTION_STATE,
  RetentionError,
  assertVerifyKeyRetention,
  changeRetention,
  pruneAnchors,
  pruneAnchorsFromStore,
  referencedKids,
  refuseKeyRemoval,
} from '../src/retention.ts'
import type { CreateSpine, SpineRequest } from '../src/retention.ts'
import { event, fixedClock } from './helpers.ts'

/**
 * Anchors are the integrity spine, so
 * the default is never to prune; an explicit prune needs a signed re-anchor;
 * keys referenced by retained anchors cannot be dropped; and every control
 * change is auditable.
 */

const NOW = new Date(Date.UTC(2026, 10, 18))
const OLD = new Date(Date.UTC(2026, 0, 1))
const KEYS_A = generateEd25519KeyPair()
const SIGNER_A = new Ed25519Signer({ privateKey: KEYS_A.privateKeyPem, kid: 'kid-a' })
const VERIFIER_A = new Ed25519Verifier({ publicKey: KEYS_A.publicKeyPem, kid: 'kid-a' })
const KEYS_B = generateEd25519KeyPair()
const SIGNER_B = new Ed25519Signer({ privateKey: KEYS_B.privateKeyPem, kid: 'kid-b' })

interface AnchorFixture {
  readonly anchors: AuditCheckpoint[]
  readonly chain: AuditChain
}

/**
 * Five anchors at seq 10/20/30/40/50 over 50 real chain records. `atFor(i)`
 * chooses each anchor's publication time so a test can select which anchors
 * time-based retention makes prunable. `signerAt(i)` chooses the signing key.
 */
function fixture(
  atFor: (i: number) => Date = () => NOW,
  signerAt: (i: number) => CheckpointSigner | undefined = () => SIGNER_A,
): AnchorFixture {
  const chain = new AuditChain({ clock: fixedClock() })
  for (let seq = 1; seq <= 50; seq++) chain.append(event({ action: `record-${seq}` }))
  const anchors: AuditCheckpoint[] = []
  for (let i = 0; i < 5; i++) {
    const previous = i === 0 ? undefined : { seq: anchors[i - 1]!.seq, hash: anchors[i - 1]!.hash }
    const signer = signerAt(i)
    anchors.push(
      publishCheckpoint({
        chainId: 'ledger-a',
        ledgerId: 'dp-1',
        head: { seq: (i + 1) * 10, hash: chain.records()[(i + 1) * 10 - 1]!.hash },
        at: atFor(i),
        ...(previous === undefined ? {} : { prev: previous }),
        ...(signer === undefined ? {} : { signer }),
      }),
    )
  }
  return { anchors, chain }
}

/** Middle range indexes 1 and 2 are old; 0, 3 and 4 are recent. */
function middleGapFixture(): AnchorFixture {
  return fixture(i => (i === 0 || i >= 3 ? NOW : OLD))
}

/** The signed spine a composition root would build with its own signer. */
function spineWith(signer: CheckpointSigner): CreateSpine {
  return (request: SpineRequest) =>
    publishCheckpoint({
      chainId: request.chainId,
      ledgerId: request.ledgerId,
      genesis: request.genesis,
      head: { seq: request.lastPruned.seq, hash: request.lastPruned.hash },
      at: request.now,
      ...(request.before === undefined ? {} : { prev: request.before }),
      signer,
    })
}

describe('anchor retention', () => {
  it('does not prune by default — anchors are the tiny integrity spine', () => {
    const { anchors } = fixture(() => OLD)
    const plan = pruneAnchors({
      anchors,
      now: NOW,
      // Even if every anchor's records are gone, the default never prunes.
      recordsStillExist: () => false,
    })

    expect(plan.pruned).toEqual([])
    expect(plan.keep).toEqual(anchors)
    expect(plan.spines).toEqual([])
    expect(plan.gapReanchored).toBe(false)
    expect(plan.verifiable).toBe(true)
    expect(plan.report.reason).toMatch(/unbounded/)
    expect(DEFAULT_RETENTION).toEqual({ retentionDays: 0, hold: false })
  })

  it('never prunes an anchor whose records still exist', () => {
    const { anchors } = middleGapFixture()
    const plan = pruneAnchors({
      anchors,
      policy: { retentionDays: 1, hold: false },
      now: NOW,
      // A record still exists for every anchor, so none may be removed.
      recordsStillExist: () => true,
    })

    expect(plan.pruned).toEqual([])
    expect(plan.keep).toEqual(anchors)
  })

  it('hold blocks pruning until it is explicitly removed', () => {
    const { anchors } = fixture(() => OLD)
    const plan = pruneAnchors({
      anchors,
      policy: { retentionDays: 1, hold: true },
      now: NOW,
      recordsStillExist: () => false,
    })

    expect(plan.pruned).toEqual([])
    expect(plan.keep).toEqual(anchors)
    expect(plan.report.hold).toBe(true)
    expect(plan.report.reason).toMatch(/hold active/)
  })

  it('engaging and releasing a hold emit auditable events', () => {
    const engaged = changeRetention(
      DEFAULT_RETENTION_STATE,
      { hold: true, reason: 'incident-42', chainId: 'ledger-a' },
      NOW,
      'admin:alice',
    )
    expect(engaged.changed).toBe(true)
    expect(engaged.state.policy.hold).toBe(true)
    expect(engaged.state.holdSince).toBe(NOW.toISOString())
    expect(engaged.state.holdReason).toBe('incident-42')
    expect(engaged.event).toMatchObject({
      type: ANCHOR_RETENTION_EVENT_TYPE,
      actor: 'admin:alice',
      action: 'hold.engage',
      target: 'ledger-a',
      outcome: 'allow',
    })
    expect(engaged.event.metadata?.reason).toBe('incident-42')

    const noChange = changeRetention(engaged.state, { hold: true }, NOW, 'admin:alice')
    expect(noChange.changed).toBe(false)

    const released = changeRetention(engaged.state, { hold: false }, NOW, 'admin:alice')
    expect(released.changed).toBe(true)
    expect(released.state.policy.hold).toBe(false)
    expect(released.state.holdSince).toBeUndefined()
    expect(released.event.action).toBe('hold.release')
  })

  it('a plain gap fails verification and is refused without a signed spine', () => {
    const { anchors } = middleGapFixture()
    // A naive middle deletion leaves anchor 40's `prev` naming the removed anchor 30.
    const plainGap = [anchors[0]!, anchors[3]!, anchors[4]!]
    const broken = verifyCheckpointLog(plainGap)
    expect(broken.valid).toBe(false)
    expect(broken.reason).toBe('checkpoint-prev')

    expect(() =>
      pruneAnchors({
        anchors,
        policy: { retentionDays: 1, hold: false },
        now: NOW,
        recordsStillExist: () => false,
        // No createSpine: the planner must fail loudly, not emit a broken log.
      }),
    ).toThrowError(expect.objectContaining({ name: 'RetentionError', reason: 'spine-missing' }))
  })

  it('a signed spine re-anchor keeps the log verifiable', () => {
    const { anchors } = middleGapFixture()
    const plan = pruneAnchors({
      anchors,
      policy: { retentionDays: 1, hold: false },
      now: NOW,
      recordsStillExist: () => false,
      createSpine: spineWith(SIGNER_A),
      verifier: VERIFIER_A,
    })

    expect(plan.pruned.map(anchor => anchor.seq)).toEqual([20, 30])
    expect(plan.spines).toHaveLength(1)
    expect(plan.spines[0]).toMatchObject({ seq: 30, alg: 'Ed25519', kid: 'kid-a' })
    expect(plan.spines[0]!.prev).toEqual({ seq: 10, hash: anchors[0]!.hash })
    expect(plan.gapReanchored).toBe(true)
    expect(plan.verifiable).toBe(true)

    const verified = verifyCheckpointLog(plan.keep)
    expect(verified.valid).toBe(true)
    expect(verified.checked).toBe(4)
    // The first anchor after the gap still names the removed head; the signed
    // spine re-signs that exact head, so its `prev` links to the spine.
    expect(plan.keep[2]!.prev).toEqual({ seq: 30, hash: anchors[2]!.hash })
    expect(plan.report.gapReanchored).toBe(true)
    expect(plan.report.gapReanchored === (plan.report.spineKids.length > 0)).toBe(true)
  })

  it('rejects an unsigned, wrong-head, or unverifiable spine', () => {
    const { anchors } = middleGapFixture()
    const base = {
      anchors,
      policy: { retentionDays: 1, hold: false },
      now: NOW,
      recordsStillExist: () => false,
      verifier: VERIFIER_A,
    }

    const unsigned = publishCheckpoint({
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      head: { seq: 30, hash: anchors[2]!.hash },
      at: NOW,
      prev: { seq: 10, hash: anchors[0]!.hash },
    })
    expect(() => pruneAnchors({ ...base, createSpine: () => unsigned }))
      .toThrowError(expect.objectContaining({ reason: 'spine-unsigned' }))

    expect(() => pruneAnchors({ ...base, createSpine: () => ({ ...planSpine(anchors), seq: 31 }) }))
      .toThrowError(expect.objectContaining({ reason: 'spine-invalid' }))

    const rogue = generateEd25519KeyPair()
    const rogueSigner = new Ed25519Signer({ privateKey: rogue.privateKeyPem, kid: 'rogue' })
    expect(() => pruneAnchors({ ...base, createSpine: spineWith(rogueSigner) }))
      .toThrowError(expect.objectContaining({ reason: 'spine-signature' }))
  })

  it('refuses to drop a verification key still referenced by a retained anchor', () => {
    const { anchors } = fixture(
      i => (i === 1 ? OLD : NOW),
      i => (i === 1 ? SIGNER_B : SIGNER_A),
    )
    expect(referencedKids(anchors)).toEqual(['kid-a', 'kid-b'])

    expect(() => refuseKeyRemoval(anchors, ['kid-b']))
      .toThrowError(expect.objectContaining({ reason: 'key-still-referenced' }))
    expect(() => refuseKeyRemoval(anchors, ['kid-c'])).not.toThrow()
    expect(() => assertVerifyKeyRetention(anchors, [
      { kid: 'kid-a', publicKey: KEYS_A.publicKeyPem },
    ])).toThrowError(expect.objectContaining({ reason: 'incomplete-verify-keys' }))
    expect(() => assertVerifyKeyRetention(anchors, [
      { kid: 'kid-a', publicKey: KEYS_A.publicKeyPem },
      { kid: 'kid-b', publicKey: KEYS_B.publicKeyPem },
    ])).not.toThrow()

    // Prune the anchor that referenced kid-b; the key is then released.
    const plan = pruneAnchors({
      anchors,
      policy: { retentionDays: 1, hold: false },
      now: NOW,
      recordsStillExist: () => false,
      createSpine: spineWith(SIGNER_A),
      verifier: VERIFIER_A,
    })
    expect(plan.pruned.map(anchor => anchor.kid)).toEqual(['kid-b'])
    expect(plan.referencedKids).toEqual(['kid-a'])
    expect(plan.releasedKids).toEqual(['kid-b'])
    expect(() => refuseKeyRemoval(plan.keep, ['kid-b'])).not.toThrow()
  })

  it('emits an audit event describing the prune decision', () => {
    const { anchors } = middleGapFixture()
    const plan = pruneAnchors({
      anchors,
      policy: { retentionDays: 1, hold: false },
      now: NOW,
      recordsStillExist: () => false,
      createSpine: spineWith(SIGNER_A),
      verifier: VERIFIER_A,
      actor: 'admin:alice',
    })

    expect(plan.event).toMatchObject({
      type: ANCHOR_RETENTION_EVENT_TYPE,
      actor: 'admin:alice',
      action: 'prune',
      target: 'ledger-a',
      outcome: 'allow',
    })
    expect(plan.event.metadata).toMatchObject({
      chainId: 'ledger-a',
      retentionDays: 1,
      hold: false,
      anchorsBefore: 5,
      anchorsAfter: 4,
      prunedSeqs: [20, 30],
      gapReanchored: true,
    })
  })

  it('reads anchors from an injected store without any filesystem assumption', async () => {
    const { anchors } = fixture()
    const store: Pick<AnchorStore, 'read'> = { read: async () => anchors }
    const plan = await pruneAnchorsFromStore({
      anchorStore: store,
      chainId: 'ledger-a',
      now: NOW,
    })

    expect(plan.chainId).toBe('ledger-a')
    expect(plan.keep).toEqual(anchors)
    expect(plan.pruned).toEqual([])
  })
})

/** A valid signed spine for the middle-range fixture, used by the mutation test. */
function planSpine(anchors: readonly AuditCheckpoint[]): AuditCheckpoint {
  return publishCheckpoint({
    chainId: 'ledger-a',
    ledgerId: 'dp-1',
    head: { seq: 30, hash: anchors[2]!.hash },
    at: NOW,
    prev: { seq: 10, hash: anchors[0]!.hash },
    signer: SIGNER_A,
  })
}

/** RetentionError is exported for callers that want to branch on the reason. */
it('exposes a named RetentionError', () => {
  const error = new RetentionError('hold-active', 'blocked')
  expect(error).toBeInstanceOf(Error)
  expect(error.name).toBe('RetentionError')
  expect(error.reason).toBe('hold-active')
})
