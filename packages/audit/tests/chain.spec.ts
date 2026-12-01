// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditRecordError,
  GENESIS_HASH,
  fromNdjson,
  parseRecord,
  recordHash,
  toNdjson,
  verifyChain,
} from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** The chain verifies; mutation, deletion, and truncation are distinguished. */

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

function mutate(record: AuditRecord, value: string): AuditRecord {
  return { ...record, event: { ...record.event, action: value } }
}

describe('the hash chain', () => {
  it('verifies a clean chain and exposes its head', () => {
    const chain = chainOf('one', 'two', 'three')
    const result = chain.verify()

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
    expect(result.head).toEqual({ seq: 3, hash: chain.records()[2]?.hash })
    expect(result.brokenAt).toBeUndefined()
    expect(result.reason).toBeUndefined()
  })

  it('starts at sequence 1 with the genesis hash and links every record', () => {
    const chain = chainOf('one', 'two')
    const [first, second] = chain.records()

    expect(first?.seq).toBe(1)
    expect(first?.prevHash).toBe(GENESIS_HASH)
    expect(second?.prevHash).toBe(first?.hash)
    expect(second?.hash).toBe(recordHash(first?.hash ?? GENESIS_HASH, second!))
    expect(chain.head()).toEqual({ seq: 2, hash: second?.hash })
  })

  it('detects a mutated middle record at its sequence', () => {
    const chain = chainOf('one', 'two', 'three')
    const [first, second, third] = chain.records()
    expect(first).toBeDefined()

    const tampered = [first!, mutate(second!, 'rewritten'), third!]
    const result = verifyChain(tampered)

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(2)
    expect(result.reason).toBe('record-hash')
    expect(result.checked).toBe(1)
    expect(result.head).toEqual({ seq: 1, hash: first?.hash })
  })

  it('detects a deleted middle record as a sequence gap', () => {
    const chain = chainOf('one', 'two', 'three')
    const [first, , third] = chain.records()

    const result = verifyChain([first!, third!])

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(3)
    expect(result.reason).toBe('sequence-gap')
  })

  it('detects a swapped pair as a sequence gap', () => {
    const chain = chainOf('one', 'two')
    const [first, second] = chain.records()

    const result = verifyChain([second!, first!])

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(2)
    expect(result.reason).toBe('sequence-gap')
  })

  it('does not detect tail truncation without an expected head — by design', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const result = verifyChain(chain.records().slice(0, 3))

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
    expect(result.head?.seq).toBe(3)
    expect(result.head?.hash).toBe(chain.records()[2]?.hash)
  })

  it('detects tail truncation against the expected head', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const head = chain.head()
    expect(head).not.toBeNull()

    const result = verifyChain(chain.records().slice(0, 3), { expectedHead: head! })

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(4)
    expect(result.reason).toBe('tail-truncated')
    expect(result.checked).toBe(3)
  })

  it('offers verifyTo as the truncation check on a chain', () => {
    const full = chainOf('one', 'two', 'three', 'four')
    const shortened = chainOf('one', 'two', 'three')

    const result = shortened.verifyTo(full.head()!)

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(4)
    expect(result.reason).toBe('tail-truncated')
  })

  it('treats an empty ledger as truncated when the checkpoint expects a head', () => {
    const result = verifyChain([], { expectedHead: { seq: 1, hash: GENESIS_HASH } })

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(1)
    expect(result.reason).toBe('tail-truncated')
    expect(result.head).toBeNull()
  })

  it('detects a checkpoint mismatch inside the chain, even with consistent hashes', () => {
    const original = chainOf('one', 'two', 'three')
    const alternate = chainOf('one', 'different', 'three')
    const checkpoint = alternate.records()[1]!
    expect(checkpoint).toBeDefined()

    const result = verifyChain(original.records(), {
      expectedHead: { seq: checkpoint!.seq, hash: checkpoint!.hash },
    })

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(2)
    expect(result.reason).toBe('checkpoint-mismatch')
  })

  it('accepts a chain that grew past the checkpoint', () => {
    const chain = chainOf('one', 'two', 'three')
    const checkpoint = chain.records()[1]!

    const result = verifyChain(chain.records(), {
      expectedHead: { seq: checkpoint!.seq, hash: checkpoint!.hash },
    })

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(3)
  })

  it('round trips through NDJSON and still verifies', () => {
    const chain = chainOf('one', 'two')
    const parsed = fromNdjson(toNdjson(chain.records()))

    expect(parsed).toEqual(chain.records())
    expect(verifyChain(parsed).valid).toBe(true)
  })

  it('verifies a stream without materialising it', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    let pulled = 0
    function* stream(): Generator<AuditRecord> {
      for (const record of chain.records()) {
        pulled++
        yield record
      }
    }

    const result = verifyChain(stream())

    expect(result.valid).toBe(true)
    expect(result.checked).toBe(4)
    expect(pulled).toBe(4)
  })

  it('stops reading a stream at the first broken record', () => {
    const chain = chainOf('one', 'two', 'three', 'four')
    const records = chain.records()
    let pulled = 0
    function* stream(): Generator<AuditRecord> {
      for (const record of records) {
        pulled++
        yield record.seq === 2 ? { ...record, event: { ...record.event, action: 'rewritten' } } : record
      }
    }

    const result = verifyChain(stream())

    expect(result.valid).toBe(false)
    expect(result.brokenAt).toBe(2)
    expect(pulled).toBe(2)
  })

  it('rejects a record that cannot be trusted to have the wire shape', () => {
    expect(() => parseRecord({ seq: 0 })).toThrow(AuditRecordError)
    expect(() => parseRecord({ ...chainOf('one').records()[0], seq: '1' })).toThrow(AuditRecordError)
    expect(() => parseRecord({ ...chainOf('one').records()[0], mode: 'everything' })).toThrow(AuditRecordError)
  })
})

describe('resume at scale', () => {
  it('loads a large chain without overflowing the call stack', () => {
    // `entries.push(...records)` passed one argument per record; V8 caps the
    // argument count around 100k, and a real audit log passes it after a busy
    // run. Resume must be O(n) in memory without an argument-count limit.
    const seed = chainOf('one').records()[0]!
    const records: AuditRecord[] = Array.from({ length: 200_000 }, (_, index) => ({
      ...seed,
      seq: index + 1,
    }))
    expect(AuditChain.resume(records).records()).toHaveLength(200_000)
  })
})
