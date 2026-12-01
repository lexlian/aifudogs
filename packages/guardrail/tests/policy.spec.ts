// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { normalizeGuardrailPolicy } from '../src/index.ts'

/**
 * The one guardrail-policy validator.
 *
 * It lives in the component that owns the policy shape; the control plane
 * applies it on write, the data plane applies it again when it installs a
 * signed bundle, and the CLI's YAML reader enforces the same rules with a
 * `StartupError`. The fixture table below is the document contract: every
 * caller that refuses one of these must refuse it here first.
 */
describe('the guardrail policy document', () => {
  it('normalizes a full document and drops absent fields', () => {
    expect(normalizeGuardrailPolicy({
      mode: 'block',
      categories: { pii: 'revise', secret: 'block' },
      tenants: { acme: { mode: 'monitor', categories: { pii: 'block' } } },
      reasoning: { mode: 'block' },
      windowSize: 2048,
    })).toEqual({
      mode: 'block',
      categories: { pii: 'revise', secret: 'block' },
      tenants: { acme: { mode: 'monitor', categories: { pii: 'block' } } },
      reasoning: { mode: 'block' },
      windowSize: 2048,
    })
    expect(normalizeGuardrailPolicy({})).toEqual({})
  })

  it('refuses the retired `redact` spelling in every position', () => {
    for (const document of [
      { mode: 'redact' },
      { categories: { pii: 'redact' } },
      { tenants: { acme: { mode: 'redact' } } },
      { tenants: { acme: { categories: { pii: 'redact' } } } },
    ]) {
      expect(() => normalizeGuardrailPolicy(document)).toThrow(/renamed to "revise"/)
    }
  })

  it('refuses `block-and-review` and an unknown mode', () => {
    expect(() => normalizeGuardrailPolicy({ mode: 'block-and-review' })).toThrow(/review queue is deferred/)
    expect(() => normalizeGuardrailPolicy({ mode: 'allow' })).toThrow(/not one this build supports/)
    expect(() => normalizeGuardrailPolicy({ reasoning: { mode: 'revise' } })).toThrow(/reasoning policy/)
  })

  it('refuses an ill-formed category key', () => {
    expect(() => normalizeGuardrailPolicy({ categories: { 'Vanity Category': 'block' } }))
      .toThrow(/not a detector family name/)
    expect(() => normalizeGuardrailPolicy({ tenants: { acme: { categories: { PII: 'block' } } } }))
      .toThrow(/not a detector family name/)
  })

  it('refuses a bad envelope, tenant entry, or window', () => {
    expect(() => normalizeGuardrailPolicy(null)).toThrow(/must be an object/)
    expect(() => normalizeGuardrailPolicy([])).toThrow(/must be an object/)
    expect(() => normalizeGuardrailPolicy({ tenants: { acme: 'block' } })).toThrow(/tenants\.acme must be an object/)
    expect(() => normalizeGuardrailPolicy({ reasoning: 'block' })).toThrow(/reasoning must be an object/)
    expect(() => normalizeGuardrailPolicy({ windowSize: -1 })).toThrow(/non-negative integer/)
    expect(() => normalizeGuardrailPolicy({ windowSize: 1.5 })).toThrow(/non-negative integer/)
  })
})
