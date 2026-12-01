// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditPublisher,
  CheckpointKeyring,
  Ed25519Signer,
  Ed25519Verifier,
  verifyAgainstCheckpoint,
} from '@aifudogs/gateway-audit'
import type { AnchorStore, AuditCheckpoint } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** D58: when a chain is anchored, that it never double-anchors, and that the anchor verifies. */

/** An anchor store that keeps what it was given. */
class MemoryAnchors implements AnchorStore {
  readonly anchors: AuditCheckpoint[] = []

  append(checkpoint: AuditCheckpoint): Promise<void> {
    this.anchors.push(checkpoint)
    return Promise.resolve()
  }

  read(chainId: string): Promise<AuditCheckpoint[]> {
    return Promise.resolve(this.anchors.filter(anchor => anchor.chainId === chainId))
  }

  latest(chainId: string): Promise<AuditCheckpoint | undefined> {
    return Promise.resolve(this.anchors.filter(anchor => anchor.chainId === chainId).at(-1))
  }
}

/** A deterministic chain. */
function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

/** A signer and the verifier that trusts it. */
function keys(): { signer: Ed25519Signer; verifier: Ed25519Verifier } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    signer: new Ed25519Signer({ privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), kid: 'k1' }),
    verifier: new Ed25519Verifier({ publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(), kid: 'k1' }),
  }
}

describe('checkpoint publication (D58)', () => {
  it('anchors on the record-count trigger and chains prev', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    const { signer } = keys()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      signer,
      policy: { everyRecords: 2 },
    })

    // One unanchored record is not enough.
    expect(await publisher.record()).toBeUndefined()
    expect(store.anchors).toHaveLength(0)

    chain.append(event({ action: 'two' }))
    const first = await publisher.record()
    expect(first?.seq).toBe(2)
    expect(store.anchors).toHaveLength(1)
    expect(store.anchors[0]?.ledgerId).toBe('dp-1')
    expect(store.anchors[0]?.signature).toBeDefined()

    chain.append(event({ action: 'three' }))
    chain.append(event({ action: 'four' }))
    const second = await publisher.record()
    expect(second?.seq).toBe(4)
    expect(second?.prev).toEqual({ seq: 2, hash: first!.hash })
    expect(store.anchors).toHaveLength(2)
  })

  it('never anchors the same head twice', async () => {
    const chain = chainOf('one', 'two')
    const store = new MemoryAnchors()
    const { signer } = keys()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      signer,
      policy: { everyRecords: 1 },
    })
    await publisher.record()
    const anchored = store.anchors.length
    // A drain right after a count-triggered publication must not duplicate it.
    await publisher.publish('drain')
    await publisher.publish('close')
    expect(store.anchors).toHaveLength(anchored)
  })

  it('treats a durable head behind the last anchor as already anchored', async () => {
    const chain = chainOf('one', 'two')
    const store = new MemoryAnchors()
    const { signer } = keys()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      signer,
      policy: { everyRecords: 1 },
    })
    // One `record()` observes the head, so a two-record chain yields one anchor.
    await publisher.record()
    expect(store.anchors).toHaveLength(1)

    // A truncated ledger or a tail drop in the deferred writer can report a
    // durable head behind the in-memory checkpoint. Re-anchoring it would
    // break `prev.seq < head.seq` on every drain and close (D8).
    const behind = chain.records()[0]!
    expect(await publisher.publish('drain', { seq: behind.seq, hash: behind.hash })).toBeUndefined()
    expect(await publisher.record(undefined, { seq: behind.seq, hash: behind.hash })).toBeUndefined()
    expect(store.anchors).toHaveLength(1)
  })

  it('publishes on the interval trigger', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    let now = 1_000_000
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      policy: { everyRecords: 0, intervalSec: 30 },
      now: () => new Date(now),
    })
    expect(await publisher.record()).toBeUndefined()
    now += 30_000
    const published = await publisher.record()
    expect(published?.seq).toBe(1)
    expect(store.anchors).toHaveLength(1)
  })

  it('publishes nothing for an empty chain', async () => {
    const store = new MemoryAnchors()
    const publisher = new AuditPublisher({
      chain: new AuditChain({ clock: fixedClock() }),
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
    })
    expect(await publisher.publish('drain')).toBeUndefined()
    expect(store.anchors).toHaveLength(0)
  })

  it('does not double-anchor when two appends race', async () => {
    const chain = chainOf('one', 'two', 'three')
    const store = new MemoryAnchors()
    const { signer } = keys()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: 'ledger-a',
      ledgerId: 'dp-1',
      signer,
      policy: { everyRecords: 1 },
    })
    // Both calls see the same head; the queue serializes them and the second
    // finds it already anchored.
    await Promise.all([publisher.record(), publisher.record(), publisher.record()])
    expect(store.anchors).toHaveLength(1)
  })

  it('produces an anchor the verifier accepts, and one it rejects after a truncation', async () => {
    const chain = chainOf('one', 'two', 'three')
    const store = new MemoryAnchors()
    const { signer, verifier } = keys()
    const publisher = new AuditPublisher({ chain, store, chainId: 'ledger-a', ledgerId: 'dp-1', signer })
    const checkpoint = await publisher.publish('test')

    const verified = verifyAgainstCheckpoint(chain.records(), checkpoint!, { verifier })
    expect(verified.valid).toBe(true)
    expect(verified.head).toEqual({ seq: 3, hash: chain.records()[2]!.hash })

    // Drop the tail: the anchor is what makes the shorter chain invalid.
    const truncated = verifyAgainstCheckpoint(chain.records().slice(0, 2), checkpoint!, { verifier })
    expect(truncated.valid).toBe(false)
    expect(truncated.reason).toBe('tail-truncated')
  })

  it('reports an unsigned chain as unsigned rather than pretending to sign', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    const publisher = new AuditPublisher({ chain, store, chainId: 'ledger-a', ledgerId: 'dp-1' })
    const checkpoint = await publisher.publish('test')
    expect(checkpoint?.signature).toBeUndefined()
    expect(checkpoint?.alg).toBeUndefined()
  })

  it('rejects a keyring whose pinned fingerprint does not match', () => {
    const { signer } = keys()
    expect(signer.kid).toBe('k1')
    const { publicKey } = generateKeyPairSync('ed25519')
    expect(() => new CheckpointKeyring({
      keys: [{ kid: 'k1', publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }],
      pinnedFingerprints: ['00'.repeat(32)],
    })).toThrow(/not in audit.trustedKeys/)
  })
})

describe('publisher restart', () => {
  it('chains prev from the anchor restored at startup', async () => {
    const chain = chainOf('one', 'two')
    const store = new MemoryAnchors()
    const { signer } = keys()
    const firstPublisher = new AuditPublisher({
      chain, store, chainId: 'ledger-a', ledgerId: 'dp-1', signer, policy: { everyRecords: 2 },
    })
    const first = await firstPublisher.record()
    expect(first?.prev).toBeUndefined()

    // A new process restores the last anchor instead of starting from scratch.
    chain.append(event({ action: 'three' }))
    chain.append(event({ action: 'four' }))
    const restarted = new AuditPublisher({
      chain, store, chainId: 'ledger-a', ledgerId: 'dp-1', signer,
      published: await store.latest('ledger-a'), policy: { everyRecords: 2 },
    })
    const second = await restarted.record()
    expect(second?.prev).toEqual({ seq: 2, hash: first!.hash })

    // The whole anchor log still verifies as one chain.
    const { verifyCheckpointLog } = await import('@aifudogs/gateway-audit')
    expect(verifyCheckpointLog(store.anchors).valid).toBe(true)
  })
})
