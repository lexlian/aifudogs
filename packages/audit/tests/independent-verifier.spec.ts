// SPDX-License-Identifier: Apache-2.0
/**
 * T-AUD-02 — an independent chain verifier.
 *
 * The design obligation is that a chain is verifiable by an implementation
 * that did not write it: another process, another machine, another language,
 * years later. The existing suite verifies the chain with the package's own
 * functions, which is self-consistency. This suite re-derives the hash chain
 * from the published rules — canonical JSON with sorted keys, `sha256(prev ‖
 * payload)`, lowercase hex — using only `node:crypto` and a local serializer.
 *
 * It deliberately does **not** import `canonicalJson` or `recordHash`: an
 * independent implementation that called the same helpers would prove nothing.
 */

import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { AuditChain, GENESIS_HASH, recordPayload, verifyChain } from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** A local canonical JSON serializer: sorted keys, JSON string escaping. */
function canonical(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string': return JSON.stringify(value)
    case 'boolean': return value ? 'true' : 'false'
    case 'number': return JSON.stringify(value)
    case 'object': break
    default: throw new TypeError(`not canonical: ${typeof value}`)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

/** A local SHA-256, lowercase hex. */
function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Recompute a record's hash from the published rules alone. */
function independentHash(prevHash: string, record: Pick<AuditRecord, 'seq' | 'at' | 'mode' | 'event'>): string {
  return sha256(`${prevHash}${canonical({ seq: record.seq, at: record.at, mode: record.mode, event: record.event })}`)
}

/** Walk a chain independently; returns the first broken sequence. */
function independentVerify(
  records: readonly AuditRecord[],
  expected?: { seq: number; hash: string },
): { valid: boolean; brokenAt?: number; reason?: string } {
  // A genesis pin names no record; check it up front, as the canonical verifier does.
  if (expected !== undefined && expected.seq === 0 && expected.hash !== GENESIS_HASH) {
    return { valid: false, brokenAt: 1, reason: 'checkpoint-mismatch' }
  }
  let prev = GENESIS_HASH
  for (const [index, record] of records.entries()) {
    if (record.seq !== index + 1) return { valid: false, brokenAt: record.seq, reason: 'sequence-gap' }
    if (record.prevHash !== prev) return { valid: false, brokenAt: record.seq, reason: 'previous-hash' }
    if (record.hash !== independentHash(prev, record)) return { valid: false, brokenAt: record.seq, reason: 'record-hash' }
    // D8: the pin is checked at its OWN sequence, the moment the walk reaches
    // it. A chain grown past a checkpoint stays valid, so the last record's hash
    // is never compared to the pinned hash.
    if (expected !== undefined && record.seq === expected.seq && record.hash !== expected.hash) {
      return { valid: false, brokenAt: expected.seq, reason: 'checkpoint-mismatch' }
    }
    prev = record.hash
  }
  // The pin was never reached: the exported chain stops short of the checkpoint.
  if (expected !== undefined && expected.seq > records.length) {
    return { valid: false, reason: 'tail-truncated' }
  }
  return { valid: true }
}

/** A chain of five records. */
function chainOf(count = 5): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (let index = 0; index < count; index++) {
    chain.append(event({ action: `action-${index}`, requestId: `req-${index}` }))
  }
  return chain
}

describe('an independent chain verifier', () => {
  it('reproduces the canonical payload byte for byte', () => {
    const chain = chainOf(1)
    const record = chain.records()[0]!
    expect(recordPayload(record)).toBe(canonical({
      seq: record.seq,
      at: record.at,
      mode: record.mode,
      event: record.event,
    }))
  })

  it('verifies a clean chain and exposes the same head', () => {
    const chain = chainOf(5)
    const records = chain.records()
    const result = independentVerify(records)
    expect(result).toEqual({ valid: true })

    const official = verifyChain(records)
    expect(official.valid).toBe(true)
    expect(official.head?.hash).toBe(records.at(-1)?.hash)
    expect(official.head?.hash).toBe(records.reduce((_previous, _record, index) => records[index]!.hash, ''))
  })

  it('detects a mutated middle record at its sequence', () => {
    const chain = chainOf(5)
    const records = [...chain.records()]
    const middle = records[2]!
    records[2] = { ...middle, event: { ...middle.event, action: 'tampered' } }

    expect(independentVerify(records)).toEqual({ valid: false, brokenAt: 3, reason: 'record-hash' })
    expect(verifyChain(records)).toMatchObject({ valid: false, brokenAt: 3, reason: 'record-hash' })
  })

  it('detects a deleted middle record as a sequence gap', () => {
    const records = [...chainOf(5).records()]
    records.splice(2, 1)

    expect(independentVerify(records, { seq: 5, hash: chainOf(5).records().at(-1)!.hash }))
      .toMatchObject({ valid: false, reason: 'sequence-gap' })
  })

  it('detects a tail truncation only when the expected head is supplied', () => {
    const chain = chainOf(5)
    const truncated = chain.records().slice(0, 3)
    const head = chain.records().at(-1)!

    // Without the expected head, a shortened chain is a consistent prefix.
    expect(independentVerify(truncated, { seq: head.seq, hash: head.hash }))
      .toEqual({ valid: false, reason: 'tail-truncated' })
    expect(verifyChain(truncated, { expectedHead: { seq: head.seq, hash: head.hash } }))
      .toMatchObject({ valid: false, reason: 'tail-truncated' })

    // The same prefix verifies as a chain when nobody claims a longer head.
    expect(independentVerify(truncated)).toEqual({ valid: true })
    expect(verifyChain(truncated).valid).toBe(true)
  })

  it('accepts a chain grown past the pinned checkpoint (D8)', () => {
    const records = chainOf(5).records()
    const pinned = { seq: 3, hash: records[2]!.hash }

    expect(independentVerify(records, pinned)).toEqual({ valid: true })
    expect(verifyChain(records, { expectedHead: pinned })).toMatchObject({ valid: true })
  })

  it('still reports a mismatch at the pinned record when the chain grew (D8)', () => {
    const records = chainOf(5).records()
    // A wrong pin at seq 3 must fail even though the chain extends to seq 5.
    const pinned = { seq: 3, hash: records[4]!.hash }

    expect(independentVerify(records, pinned)).toEqual({ valid: false, brokenAt: 3, reason: 'checkpoint-mismatch' })
    expect(verifyChain(records, { expectedHead: pinned })).toMatchObject({ valid: false, reason: 'checkpoint-mismatch' })
  })

  it('emits lowercase 64-character hex that another language can compare', () => {
    for (const record of chainOf(3).records()) {
      expect(record.hash).toMatch(/^[0-9a-f]{64}$/)
      expect(record.prevHash).toMatch(/^[0-9a-f]{64}$/)
      expect(record.hash).toBe(independentHash(record.prevHash, record))
    }
  })
})
