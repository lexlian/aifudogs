// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { GUARDRAIL_MODES, draftMode, modeProblem, tenantModeProblems } from '../src/lib/guardrail-draft.ts'

/**
 * The Content safety editor refuses `redact` before a round trip and flags a
 * stored policy that still carries it. The server remains the authority; these
 * are the messages the operator sees first, and they must say the same thing
 * the control plane says (`control/src/guardrail.ts`).
 */
describe('the guardrail draft validator', () => {
  it('accepts the four modes this build supports', () => {
    for (const mode of GUARDRAIL_MODES) expect(modeProblem(mode, 'mode')).toBeUndefined()
  })

  it('names the rename for the retired `redact` spelling', () => {
    expect(modeProblem('redact', 'tenants.acme.mode')).toBe('tenants.acme.mode: "redact" was renamed to "revise"')
  })

  it('refuses `block-and-review` until the queue ships, and any unknown value', () => {
    expect(modeProblem('block-and-review', 'mode')).toContain('review queue')
    expect(modeProblem('allow', 'mode')).toContain('is not one of')
    expect(modeProblem(undefined, 'mode')).toContain('is not one of')
  })

  it('falls back to monitor for a value a select cannot render', () => {
    expect(draftMode('redact')).toBe('monitor')
    expect(draftMode('revise')).toBe('revise')
    expect(draftMode(undefined)).toBe('monitor')
  })

  it('finds a retired mode inside a tenant override', () => {
    expect(tenantModeProblems({
      acme: { mode: 'redact', categories: { pii: 'block' } },
      beta: { categories: { secret: 'revise' } },
    })).toEqual(['tenants.acme.mode: "redact" was renamed to "revise"'])
  })

  it('finds a retired mode inside a tenant category and a malformed block', () => {
    expect(tenantModeProblems({ acme: { categories: { pii: 'redact' } } }))
      .toEqual(['tenants.acme.categories.pii: "redact" was renamed to "revise"'])
    expect(tenantModeProblems([])).toEqual(['tenants must be an object keyed by tenant id'])
    expect(tenantModeProblems({ acme: 'block' })).toEqual(['tenants.acme must be an object'])
  })

  it('accepts an absent or usable tenant block', () => {
    expect(tenantModeProblems(undefined)).toEqual([])
    expect(tenantModeProblems({})).toEqual([])
    expect(tenantModeProblems({ acme: { mode: 'block', categories: { pii: 'revise' } } })).toEqual([])
  })
})
