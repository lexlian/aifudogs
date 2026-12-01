// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AUDIT_MODES,
  AuditChain,
  DEFAULT_AUDIT_MODE,
  applyMode,
  fromNdjson,
  sha256Hex,
  toNdjson,
  verifyChain,
} from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** The mode in force is recorded on every event and survives a round trip. */

describe('logging modes', () => {
  it('defaults to metadata_only', () => {
    expect(DEFAULT_AUDIT_MODE).toBe('metadata_only')
    expect(AUDIT_MODES).toEqual(['metadata_only', 'full_payload'])
  })

  it('records metadata_only on the record and drops the text but keeps the hash', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    const record = chain.append(event({ input: 'transfer 4111 1111 1111 1111', output: 'done' }))

    expect(record.mode).toBe('metadata_only')
    expect(record.event.input).toBeUndefined()
    expect(record.event.output).toBeUndefined()
    expect(record.event.inputHash).toBe(sha256Hex('transfer 4111 1111 1111 1111'))
    expect(record.event.outputHash).toBe(sha256Hex('done'))
    expect(record.event.actor).toBe('admin:alice')
    expect(record.event.target).toBe('acme/eng')
  })

  it('records full_payload and keeps the text alongside the hash', () => {
    const chain = new AuditChain({ clock: fixedClock(), mode: 'full_payload' })
    const record = chain.append(event({ input: 'the prompt', output: 'the answer' }))

    expect(record.mode).toBe('full_payload')
    expect(record.event.input).toBe('the prompt')
    expect(record.event.output).toBe('the answer')
    expect(record.event.inputHash).toBe(sha256Hex('the prompt'))
    expect(record.event.outputHash).toBe(sha256Hex('the answer'))
  })

  it('records a per-append override on that record only', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    const metadata = chain.append(event({ input: 'one' }), 'metadata_only')
    const full = chain.append(event({ input: 'two' }), 'full_payload')

    expect(metadata.mode).toBe('metadata_only')
    expect(full.mode).toBe('full_payload')
    expect(chain.records().map(record => record.mode)).toEqual(['metadata_only', 'full_payload'])
  })

  it('never leaves the text in metadata_only, even when the caller supplied it', () => {
    const shaped = applyMode(event({ input: 'secret', output: 'secret too' }), 'metadata_only')
    expect(JSON.stringify(shaped)).not.toContain('secret')
  })

  it('survives an NDJSON round trip with the mode intact', () => {
    const chain = new AuditChain({ clock: fixedClock(), mode: 'full_payload' })
    chain.append(event({ input: 'kept' }))
    chain.append(event({ input: 'also kept' }))

    const parsed = fromNdjson(toNdjson(chain.records()))
    expect(parsed.map(record => record.mode)).toEqual(['full_payload', 'full_payload'])
    expect(parsed.map(record => record.event.input)).toEqual(['kept', 'also kept'])
  })

  it('hashes the mode, so it cannot be flipped without breaking the chain', () => {
    const chain = new AuditChain({ clock: fixedClock() })
    chain.append(event({ input: 'text' }))
    const [record] = chain.records()
    expect(record).toBeDefined()

    const flipped = [{ ...record!, mode: 'full_payload' as const }]
    const tampered = verifyChain(flipped)

    expect(tampered.valid).toBe(false)
    expect(tampered.reason).toBe('record-hash')
    expect(chain.verify().valid).toBe(true)
  })
})
