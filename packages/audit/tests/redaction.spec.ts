// SPDX-License-Identifier: Apache-2.0
/**
 * Deterministic, versioned redaction before hashing.
 *
 * The old `metadata_only` guarantee was "the raw text is absent"; that is not
 * enough when the hash of an unsalted, low-entropy secret can be brute-forced.
 * These tests pin the stronger contract: with a policy, the *bytes that are
 * hashed and stored* are redacted, the decision is inside the chained record,
 * and the result is reproducible.
 */

import { describe, expect, it } from 'vitest'
import {
  AuditRedactionError,
  applyMode,
  redactEventFields,
  redactText,
  redactionPolicyHash,
} from '../src/mode.ts'
import { AuditChain } from '../src/chain.ts'
import { sha256Hex } from '../src/canonical.ts'
import type { AuditRedactionPolicy } from '../src/mode.ts'
import { event, fixedClock } from './helpers.ts'

const SSN = '123-45-6789'

const policy: AuditRedactionPolicy = {
  version: 'pii-v1',
  rules: [
    { kind: 'detector', name: 'ssn', detector: 'ssn' },
    { kind: 'detector', name: 'email', detector: 'email' },
  ],
}

function sensitive(): ReturnType<typeof event> {
  return event({
    action: 'chat.complete',
    input: `my social security number is ${SSN}`,
    output: 'I cannot help with that.',
    metadata: { model: 'mock-chat' },
  })
}

function decisionOf(shaped: ReturnType<typeof applyMode>): Record<string, unknown> {
  const metadata = shaped.metadata as Record<string, unknown> | undefined
  expect(metadata?.redaction, 'the redaction decision must be in event.metadata').toBeDefined()
  return metadata!.redaction as Record<string, unknown>
}

describe('deterministic redaction', () => {
  it('produces identical text, hashes and decisions for the same input and policy', () => {
    const first = applyMode(sensitive(), 'full_payload', policy)
    const second = applyMode(sensitive(), 'full_payload', policy)
    expect(first).toEqual(second)
    expect(redactText(sensitive().input!, policy)).toEqual(redactText(sensitive().input!, policy))
    expect(redactEventFields(sensitive(), policy)).toEqual(redactEventFields(sensitive(), policy))
  })

  it('hashes the REDACTED text in both modes, never the raw secret', () => {
    const expectedInput = redactText(sensitive().input!, policy).text
    const expectedOutput = redactText(sensitive().output!, policy).text
    expect(expectedInput).not.toContain(SSN)

    for (const mode of ['metadata_only', 'full_payload'] as const) {
      const shaped = applyMode(sensitive(), mode, policy)
      expect(shaped.inputHash, mode).toBe(sha256Hex(expectedInput))
      expect(shaped.inputHash, mode).not.toBe(sha256Hex(sensitive().input!))
      expect(shaped.outputHash, mode).toBe(sha256Hex(expectedOutput))
      expect(JSON.stringify(shaped), mode).not.toContain(SSN)
    }
  })

  it('stores only redacted text in full_payload', () => {
    const shaped = applyMode(sensitive(), 'full_payload', policy)
    expect(shaped.input).toBe(redactText(sensitive().input!, policy).text)
    expect(shaped.output).toBe(redactText(sensitive().output!, policy).text)
    expect(shaped.input).not.toContain(SSN)
  })

  it('records the decision — version, policy hash, rules fired, count, fields — in metadata', () => {
    const shaped = applyMode(sensitive(), 'full_payload', policy)
    expect(decisionOf(shaped)).toMatchObject({
      applied: true,
      version: 'pii-v1',
      rules: ['ssn'],
      matches: 1,
      fields: ['input'],
    })
    expect(decisionOf(shaped).policyHash).toBe(redactionPolicyHash(policy))
    expect(decisionOf(shaped).policyHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('never silently claims clean: an explicit decision is recorded when nothing matched', () => {
    const shaped = applyMode(event({ action: 'chat.complete', input: 'hello', output: 'world' }), 'metadata_only', policy)
    expect(decisionOf(shaped)).toMatchObject({
      applied: true,
      version: 'pii-v1',
      rules: [],
      matches: 0,
      fields: [],
    })
    expect(shaped.inputHash).toBe(sha256Hex('hello'))
  })

  it('supports named detectors and caller regex, with global matching forced', () => {
    const mixed: AuditRedactionPolicy = {
      version: 'mixed-v1',
      rules: [
        { kind: 'detector', name: 'email', detector: 'email' },
        { kind: 'detector', name: 'apiKey', detector: 'apiKey' },
        { kind: 'regex', name: 'digits', pattern: '\\d+', replacement: '#' },
      ],
    }
    const result = redactText('mail a@b.com key sk-abcdefghijklmnop 42 and 43', mixed)
    expect(result.text).toBe('mail [REDACTED:EMAIL] key [REDACTED:KEY] # and #')
    expect(result.matches).toBe(4)
    expect(decisionOf(applyMode(event({ input: 'a@b.com' }), 'metadata_only', mixed)).rules).toEqual(['email'])
  })

  it('keeps the historical, unredacted shape when no policy is given', () => {
    const shaped = applyMode(sensitive(), 'full_payload')
    expect(shaped.input).toBe(sensitive().input)
    expect(shaped.metadata).toEqual({ model: 'mock-chat' })
    expect(shaped.metadata).not.toHaveProperty('redaction')
  })

  it('fails loudly on a malformed policy instead of leaking raw text', () => {
    expect(() => redactText('x', { version: '', rules: [] })).toThrow(AuditRedactionError)
    expect(() => redactText('x', { version: 'v', rules: [{ kind: 'detector', name: 'x', detector: 'nope' as never }] }))
      .toThrow(/unknown detector/)
    // `$&` would echo the matched secret back; it is refused, not honoured.
    expect(() => redactText('x', { version: 'v', rules: [{ kind: 'regex', name: 'x', pattern: 'x', replacement: '$&' }] }))
      .toThrow(/\$/)
  })

  it('chains a policy attached to the event — no chain.ts change needed', () => {
    const chain = new AuditChain({ clock: fixedClock(), mode: 'full_payload' })
    const record = chain.append(event({ action: 'chat.complete', input: `ssn ${SSN}`, redaction: policy }))

    expect(JSON.stringify(chain.records())).not.toContain(SSN)
    expect(record.event.metadata?.redaction).toMatchObject({ version: 'pii-v1', rules: ['ssn'], matches: 1 })
    expect(chain.verify().valid).toBe(true)
    // The decision survives a round trip through the wire shape.
    expect(JSON.parse(JSON.stringify(record)).event.metadata.redaction).toMatchObject({ version: 'pii-v1' })
  })
})
