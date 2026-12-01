// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createRequestScope, guardrailDecisionRecord, setGuardrailFacts } from '@aifudogs/gateway-plugin'
import type { GuardrailFacts } from '@aifudogs/gateway-plugin'
import type { Principal } from '@aifudogs/gateway-core'
import { guardrailFactsOf } from '../src/usage-record.ts'

/**
 * The usage row's declared subset of the guardrail decision (D3).
 *
 * The row is billing, not evidence: it keeps the fields that price and
 * attribute a decision and deliberately omits `hits` (the audit record keeps
 * them) and the derived `terminated` flag (the row has its own
 * `terminatedByGuardrail`, settled from the request outcome). The subset is
 * asserted against the full projection so a field that moves between the two
 * shapes fails here, not in review.
 */

const principal: Principal = { tenant: 'acme', principalId: 'user-1', roles: [] }

const facts: GuardrailFacts = {
  mode: 'block',
  action: 'block',
  surface: 'streamChunk',
  layer: 2,
  ruleIds: ['pii.email', 'secrets.aws-key'],
  hits: [
    {
      ruleId: 'pii.email',
      category: 'pii',
      surface: 'streamChunk',
      layer: 2,
      matches: 2,
      channel: 'text',
    },
  ],
  redactions: 2,
  policyVersion: 'rules-v1:decision-record',
  degraded: true,
}

/** A scope carrying the fixture decision. */
async function scopeWithFacts(): Promise<Awaited<ReturnType<typeof createRequestScope>>['scope']> {
  const ctx = new Context()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  setGuardrailFacts(handle.scope, facts)
  return handle.scope
}

describe('the usage row guardrail facts', () => {
  it('keeps the billing subset and omits hits and terminated', async () => {
    const row = guardrailFactsOf(await scopeWithFacts())
    expect(row).toEqual({
      mode: 'block',
      action: 'block',
      surface: 'streamChunk',
      layer: 2,
      ruleIds: ['pii.email', 'secrets.aws-key'],
      redactions: 2,
      policyVersion: 'rules-v1:decision-record',
      degraded: true,
    })
    expect(row).not.toHaveProperty('hits')
    expect(row).not.toHaveProperty('terminated')
  })

  it('is the full record minus exactly the declared omissions', async () => {
    const row = guardrailFactsOf(await scopeWithFacts())
    const { hits: _hits, terminated: _terminated, ...declared } = guardrailDecisionRecord(facts)
    expect(row).toEqual(declared)
  })

  it('is absent when no guardrail ran', async () => {
    const ctx = new Context()
    const handle = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    expect(guardrailFactsOf(handle.scope)).toBeUndefined()
  })
})
