// SPDX-License-Identifier: Apache-2.0
/**
 * A signed checkpoint is a trusted prefix — the startup walk only reads
 * the unanchored tail — but the prefix must still be covered by records, and
 * nothing may be anchored before it is durable.
 */

import { describe, expect, it, vi } from 'vitest'
import { AuditChain, verifyChain, verifyChainAsync } from '../src/chain.ts'
import {
  checkAnchorCoverage,
  publishCheckpoint,
  trustedHeadFromCheckpoint,
  verifyAgainstCheckpoint,
} from '../src/checkpoint.ts'
import { keyringFromVerifyKeys, loadTrustedAnchor } from '../src/anchor.ts'
import { AuditPublisher } from '../src/publisher.ts'
import {
  CheckpointKeyring,
  Ed25519Signer,
  generateEd25519KeyPair,
} from '../src/signing.ts'
import type { AuditRecord, ChainHead } from '../src/chain.ts'
import type { AuditCheckpoint, CheckpointSigner } from '../src/checkpoint.ts'
import type { AnchorStore, HighWaterMark, HighWaterMarkOutcome } from '../src/anchor.ts'
import { START, event, fixedClock } from './helpers.ts'

const CHAIN_ID = 'ledger-a'
const LEDGER_ID = 'dp-1'
const KID = 'audit-local'
const KEYS = generateEd25519KeyPair()
const SIGNER = new Ed25519Signer({ privateKey: KEYS.privateKeyPem, kid: KID })

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

function keyring(): CheckpointKeyring {
  return new CheckpointKeyring({ keys: [{ kid: KID, publicKey: KEYS.publicKeyPem }] })
}

function checkpointAt(
  chain: AuditChain,
  seq: number,
  prev?: AuditCheckpoint,
  signer: CheckpointSigner | undefined = SIGNER,
): AuditCheckpoint {
  return publishCheckpoint({
    chainId: CHAIN_ID,
    ledgerId: LEDGER_ID,
    head: { seq, hash: chain.records()[seq - 1]!.hash },
    at: new Date(START),
    ...(prev === undefined ? {} : { prev: { seq: prev.seq, hash: prev.hash } }),
    ...(signer === undefined ? {} : { signer }),
  })
}

const trustOptions = () => ({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, verifier: keyring() })

/** An in-memory anchor log. */
class MemoryAnchors implements AnchorStore {
  readonly anchors: AuditCheckpoint[] = []
  async append(checkpoint: AuditCheckpoint): Promise<void> {
    this.anchors.push(checkpoint)
  }
  async read(chainId: string): Promise<AuditCheckpoint[]> {
    return this.anchors.filter(anchor => anchor.chainId === chainId)
  }
  async latest(chainId: string): Promise<AuditCheckpoint | undefined> {
    return this.anchors.filter(anchor => anchor.chainId === chainId).at(-1)
  }
}

/** An in-memory high-water mark, seeded to simulate a previous verifier. */
class MemoryHWM implements HighWaterMark {
  private head: ChainHead | undefined
  constructor(head?: ChainHead) {
    this.head = head
  }
  async read(): Promise<ChainHead | undefined> {
    return this.head
  }
  async observe(_chainId: string, head: ChainHead): Promise<HighWaterMarkOutcome> {
    if (this.head === undefined || head.seq > this.head.seq) {
      this.head = { seq: head.seq, hash: head.hash }
      return 'advanced'
    }
    if (head.seq < this.head.seq) return 'rollback'
    return head.hash === this.head.hash ? 'unchanged' : 'fork'
  }
}

describe('trusted-prefix verification', () => {
  it('accepts a signed head and verifies only the unanchored tail', async () => {
    const chain = chainOf('one', 'two', 'three', 'four', 'five', 'six')
    const records = chain.records()
    const anchor = checkpointAt(chain, 3)
    expect(anchor.signature).toBeDefined()

    const trusted = trustedHeadFromCheckpoint(anchor, trustOptions())
    expect(trusted.trusted).toBe(true)
    expect(trusted.start).toEqual({ seq: 3, hash: records[2]!.hash })

    const tail = records.slice(3)
    let pulled = 0
    async function* stream(): AsyncGenerator<AuditRecord> {
      for (const record of tail) {
        pulled++
        yield record
      }
    }
    const result = await verifyChainAsync(stream(), {
      start: trusted.start,
      expectedHead: chain.head()!,
    })
    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
    expect(pulled).toBe(3)
    expect(result.head).toEqual(chain.head())

    // With no tail, the trusted head itself is the verified head.
    const anchoredOnly = verifyChain([], { start: trusted.start, expectedHead: anchor })
    expect(anchoredOnly.valid).toBe(true)
    expect(anchoredOnly.checked).toBe(0)
    expect(anchoredOnly.head).toEqual(trusted.start)
  })

  it('threads start through verifyAgainstCheckpoint for a tail', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const anchor = checkpointAt(chain, 2)
    const start = trustedHeadFromCheckpoint(anchor, trustOptions()).start

    const result = verifyAgainstCheckpoint(chain.records().slice(2), anchor, {
      verifier: keyring(),
      start,
    })
    expect(result.valid).toBe(true)
    expect(result.checked).toBe(2)
    expect(result.head).toEqual(chain.head())
  })

  it('keeps tail-truncation detection across the trusted prefix', () => {
    const chain = chainOf('one', 'two', 'three', 'four', 'five', 'six')
    const records = chain.records()
    const anchor = checkpointAt(chain, 3)
    const start = trustedHeadFromCheckpoint(anchor, trustOptions()).start

    const short = verifyChain(records.slice(3, 5), { start, expectedHead: chain.head()! })
    expect(short.valid).toBe(false)
    expect(short.reason).toBe('tail-truncated')
    expect(short.brokenAt).toBe(6)

    const missingTail = verifyChain([], { start, expectedHead: chain.head()! })
    expect(missingTail.reason).toBe('tail-truncated')
    expect(missingTail.brokenAt).toBe(4)
  })

  it('resumes a chain from the trusted head and appends linked to it', () => {
    const chain = chainOf('one', 'two', 'three', 'four', 'five', 'six')
    const records = chain.records()
    const start = trustedHeadFromCheckpoint(checkpointAt(chain, 3), trustOptions()).start

    const resumed = AuditChain.resumeFrom(start!, records.slice(3))
    expect(resumed.head()).toEqual(chain.head())
    expect(resumed.verify({ start }).valid).toBe(true)

    const next = resumed.append(event({ action: 'seven' }))
    expect(next.seq).toBe(7)
    expect(next.prevHash).toBe(chain.head()!.hash)
    expect(resumed.verify().valid).toBe(true)
    expect(resumed.verify({ expectedHead: { seq: 7, hash: next.hash } }).valid).toBe(true)
  })
})

describe('anchor coverage', () => {
  it('detects a deleted anchored prefix that a tail walk cannot see', async () => {
    const chain = chainOf('one', 'two', 'three', 'four', 'five', 'six')
    const records = chain.records()
    const first = checkpointAt(chain, 2)
    const second = checkpointAt(chain, 4, first)
    const third = checkpointAt(chain, 6, second)
    const anchors = [first, second, third]
    const start = trustedHeadFromCheckpoint(third, trustOptions()).start

    // The tail after the last anchor is empty: a trusted-prefix walk alone
    // reports success even though every anchored record is gone.
    expect(verifyChain([], { start, expectedHead: third }).valid).toBe(true)

    const deleted = await checkAnchorCoverage(anchors, {
      latestSeq: 6,
      recordAt: () => undefined,
    })
    expect(deleted.covered).toBe(false)
    expect(deleted.checked).toBe(3)
    expect(deleted.missing).toEqual([2, 4, 6])

    // A partial deletion: anchors 4 and 6 still have matching records.
    const retained = records.slice(3)
    const partial = await checkAnchorCoverage(anchors, {
      latestSeq: 6,
      recordAt: seq => retained.find(record => record.seq === seq),
    })
    expect(partial.missing).toEqual([2])
    expect(partial.mismatched).toEqual([])
    expect(partial.covered).toBe(false)
  })

  it('detects an anchored record whose hash was replaced', async () => {
    const chain = chainOf('one', 'two', 'three')
    const anchor = checkpointAt(chain, 2)
    const result = await checkAnchorCoverage([anchor], {
      latestSeq: 3,
      recordAt: seq => ({ ...chain.records()[seq - 1]!, hash: 'f'.repeat(64) }),
    })
    expect(result.mismatched).toEqual([2])
    expect(result.covered).toBe(false)

    const good = await checkAnchorCoverage([anchor], {
      latestSeq: 3,
      recordAt: seq => chain.records()[seq - 1],
    })
    expect(good.covered).toBe(true)
    expect(good.checked).toBe(1)
  })

  it('skips anchors outside the retained record range', async () => {
    const chain = chainOf('one', 'two', 'three', 'four', 'five', 'six')
    const first = checkpointAt(chain, 2)
    const last = checkpointAt(chain, 6, first)
    const result = await checkAnchorCoverage([first, last], {
      earliestSeq: 5,
      latestSeq: 6,
      recordAt: seq => chain.records()[seq - 1],
    })
    expect(result.checked).toBe(1)
    expect(result.covered).toBe(true)
  })
})

describe('unverifiable anchors fall back to a full walk (AP8)', () => {
  it('refuses unsigned, corrupt, unknown-key, missing-key and wrong-chain anchors', () => {
    const chain = chainOf('one', 'two')
    const signed = checkpointAt(chain, 2)

    expect(trustedHeadFromCheckpoint(signed, trustOptions()).trusted).toBe(true)
    const unsigned: AuditCheckpoint = {
      version: signed.version,
      chainId: signed.chainId,
      ledgerId: signed.ledgerId,
      genesis: signed.genesis,
      seq: signed.seq,
      hash: signed.hash,
      at: signed.at,
      records: signed.records,
    }
    expect(trustedHeadFromCheckpoint(unsigned, trustOptions()))
      .toMatchObject({ trusted: false, start: undefined, reason: 'unsigned' })
    expect(trustedHeadFromCheckpoint(signed, { chainId: CHAIN_ID, ledgerId: LEDGER_ID }))
      .toMatchObject({ trusted: false, reason: 'no-verifier' })
    expect(trustedHeadFromCheckpoint({ ...signed, signature: 'YmFk' }, trustOptions()))
      .toMatchObject({ trusted: false, reason: 'signature' })
    expect(trustedHeadFromCheckpoint(signed, { ...trustOptions(), genesis: 'a'.repeat(64) }))
      .toMatchObject({ trusted: false, reason: 'identity' })

    const other = generateEd25519KeyPair()
    const rogue = checkpointAt(chain, 2, undefined, new Ed25519Signer({
      privateKey: other.privateKeyPem,
      kid: 'rogue',
    }))
    expect(trustedHeadFromCheckpoint(rogue, trustOptions()))
      .toMatchObject({ trusted: false, reason: 'unknown-key' })
  })

  it('loadTrustedAnchor verifies the log, then detects a high-water rollback', async () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const first = checkpointAt(chain, 2)
    const second = checkpointAt(chain, 4, first)
    const store = new MemoryAnchors()
    await store.append(first)
    await store.append(second)

    const hwm = new MemoryHWM()
    const loaded = await loadTrustedAnchor({
      store,
      highWaterMark: hwm,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      verifier: keyring(),
    })
    expect(loaded.start).toEqual({ seq: 4, hash: chain.head()!.hash })
    expect(loaded.anchors).toHaveLength(2)
    expect(await hwm.read(CHAIN_ID)).toEqual(loaded.start)

    // A previous verifier already accepted a higher head: this anchor is older.
    const advanced = new MemoryHWM({ seq: 6, hash: 'a'.repeat(64) })
    const rolled = await loadTrustedAnchor({
      store,
      highWaterMark: advanced,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      verifier: keyring(),
    })
    expect(rolled.start).toBeUndefined()
    expect(rolled.reason).toBe('high-water-rollback')
    expect(await advanced.read(CHAIN_ID)).toEqual({ seq: 6, hash: 'a'.repeat(64) })
  })

  it('loadTrustedAnchor refuses a broken prev chain and a corrupt signature', async () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const first = checkpointAt(chain, 2)
    const second = checkpointAt(chain, 4)
    const store = new MemoryAnchors()
    await store.append(first)
    await store.append(second)

    const broken = await loadTrustedAnchor({
      store,
      highWaterMark: new MemoryHWM(),
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      verifier: keyring(),
    })
    expect(broken.start).toBeUndefined()
    expect(broken.reason).toBe('anchor-log')

    const corrupt = new MemoryAnchors()
    await corrupt.append(first)
    await corrupt.append({ ...second, prev: { seq: 2, hash: first.hash }, signature: 'YmFk' })
    const rejected = await loadTrustedAnchor({
      store: corrupt,
      highWaterMark: new MemoryHWM(),
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      verifier: keyring(),
    })
    expect(rejected.start).toBeUndefined()
    expect(rejected.reason).toBe('signature')
  })

  it('builds the startup verifier from the verifyKeys PEM map', () => {
    const built = keyringFromVerifyKeys({ [KID]: KEYS.publicKeyPem })
    expect(built?.kids).toEqual([KID])
    expect(keyringFromVerifyKeys(undefined)).toBeUndefined()
    expect(keyringFromVerifyKeys({})).toBeUndefined()
    expect(() => keyringFromVerifyKeys({ '': KEYS.publicKeyPem })).toThrow()
  })
})

describe('durability before anchoring', () => {
  it('refuses to anchor a non-durable head and reports the degradation', async () => {
    const chain = chainOf('one', 'two')
    const store = new MemoryAnchors()
    let durable = false
    const onUndurableHead = vi.fn()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      signer: SIGNER,
      policy: { everyRecords: 2 },
      headIsDurable: () => durable,
      onUndurableHead,
    })

    // The count trigger is due, but the head is not on disk yet.
    expect(await publisher.record()).toBeUndefined()
    expect(store.anchors).toHaveLength(0)
    expect(publisher.latest).toBeUndefined()
    expect(publisher.lastUndurableHead).toEqual(chain.head())
    expect(onUndurableHead).toHaveBeenCalledWith(chain.head())

    // A mandatory trigger cannot force an anchor for a non-durable head.
    expect(await publisher.publish('drain')).toBeUndefined()
    expect(store.anchors).toHaveLength(0)

    durable = true
    const published = await publisher.publish('drain')
    expect(published?.seq).toBe(2)
    expect(store.anchors).toHaveLength(1)
    expect(publisher.latest).toEqual(published)
    expect(publisher.lastUndurableHead).toBeUndefined()
  })

  it('fails closed when the durability check throws', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      signer: SIGNER,
      headIsDurable: () => {
        throw new Error('sink read failed')
      },
    })
    expect(await publisher.publish('close')).toBeUndefined()
    expect(store.anchors).toHaveLength(0)
    expect(publisher.lastUndurableHead).toEqual(chain.head())
  })

  it('does not change the cadence when the head is durable', async () => {
    const chain = chainOf('one')
    const store = new MemoryAnchors()
    const publisher = new AuditPublisher({
      chain,
      store,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      signer: SIGNER,
      policy: { everyRecords: 2 },
      headIsDurable: () => true,
    })
    expect(await publisher.record()).toBeUndefined()
    chain.append(event({ action: 'two' }))
    expect(await publisher.record()).toBeDefined()
    expect(store.anchors).toHaveLength(1)
  })
})
