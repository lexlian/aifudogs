// SPDX-License-Identifier: Apache-2.0
/**
 * T-AUD-04 — the audit logging modes.
 *
 * `metadata_only` is the default, so a leak here is the
 * default path leaking prompt text into the trail. The contract is narrow and
 * testable: the text is absent, the hashes are present in both modes, the mode
 * is part of the hashed record, and no optional field is serialized as
 * `undefined`.
 */

import { describe, expect, it } from 'vitest'
import { AuditChain, applyMode, sha256Hex } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** An event carrying content a tenant did not opt in to storing. */
const sensitive = event({
  action: 'chat.complete',
  input: 'my social security number is 123-45-6789',
  output: 'I cannot help with that.',
  metadata: { model: 'mock-chat', outcome: 'allow' },
})

describe('the audit logging modes', () => {
  it('drops input and output in metadata_only', () => {
    const shaped = applyMode(sensitive, 'metadata_only')
    expect(shaped).not.toHaveProperty('input')
    expect(shaped).not.toHaveProperty('output')
    expect(JSON.stringify(shaped)).not.toContain('123-45-6789')
    expect(JSON.stringify(shaped)).not.toContain('I cannot help')
  })

  it('records the hashes in both modes', () => {
    for (const mode of ['metadata_only', 'full_payload'] as const) {
      const shaped = applyMode(sensitive, mode)
      expect(shaped.inputHash, mode).toBe(sha256Hex(sensitive.input!))
      expect(shaped.outputHash, mode).toBe(sha256Hex(sensitive.output!))
    }
  })

  it('retains the payload in full_payload', () => {
    const shaped = applyMode(sensitive, 'full_payload')
    expect(shaped.input).toBe(sensitive.input)
    expect(shaped.output).toBe(sensitive.output)
  })

  it('never serializes an optional member as undefined', () => {
    for (const mode of ['metadata_only', 'full_payload'] as const) {
      for (const [key, value] of Object.entries(applyMode(sensitive, mode))) {
        expect(value, `${mode}.${key}`).not.toBeUndefined()
      }
    }
    // An event with no content gets no hash members at all.
    const bare = applyMode(event({ input: undefined, output: undefined }), 'metadata_only')
    expect(bare).not.toHaveProperty('inputHash')
    expect(bare).not.toHaveProperty('outputHash')
  })

  it('keeps metadata in both modes', () => {
    for (const mode of ['metadata_only', 'full_payload'] as const) {
      expect(applyMode(sensitive, mode).metadata).toEqual({ model: 'mock-chat', outcome: 'allow' })
    }
  })

  it('makes the mode part of the hashed record', () => {
    const metadataChain = new AuditChain({ clock: fixedClock(), mode: 'metadata_only' })
    const fullChain = new AuditChain({ clock: fixedClock(), mode: 'full_payload' })
    const first = metadataChain.append(sensitive)
    const second = fullChain.append(sensitive)

    expect(first.mode).toBe('metadata_only')
    expect(second.mode).toBe('full_payload')
    expect(first.hash).not.toBe(second.hash)
    // Both chains still verify: the mode is covered by the hash, not an
    // out-of-band flag a verifier has to guess.
    expect(metadataChain.verify().valid).toBe(true)
    expect(fullChain.verify().valid).toBe(true)
  })

  it('does not put the content into the serialized chain in metadata_only', () => {
    const chain = new AuditChain({ clock: fixedClock(), mode: 'metadata_only' })
    chain.append(sensitive)
    const text = JSON.stringify(chain.records())
    expect(text).not.toContain('123-45-6789')
    expect(text).toContain('inputHash')
    expect(text).toContain('outputHash')
  })
})
