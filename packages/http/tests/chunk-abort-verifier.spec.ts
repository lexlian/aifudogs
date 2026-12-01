// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ChunkAbort } from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import { isChunkAbort, requestOutcomeOf } from '../src/outcome.ts'
import { blockReason } from '../src/anthropic-governance.ts'

/**
 * Owner decision §9 Q5: one ChunkAbort verifier that requires
 * the class instance. A look-alike carrying only `name: 'ChunkAbort'` is an
 * ordinary error — understating moderation is safer than falsely claiming a
 * governance control fired. Both classification routes (the outcome vocabulary
 * and the governance codec's block reason) must agree for the same value.
 */

/** A scope with no facts and no abort reason, so only the error decides. */
function bareScope(): RequestScope {
  const data = new Map<string, unknown>()
  return {
    requestId: 'req-chunk-abort-verifier',
    tenant: 'acme',
    cacheNamespace: 'acme',
    degradations: [],
    isDisabled: () => false,
    markDegraded: () => { /* not used here */ },
    disable: () => { /* not used here */ },
    setData: (key: string, value: unknown) => { data.set(key, value) },
    getData: (key: string) => data.get(key),
  } as unknown as RequestScope
}

const realAbort = new ChunkAbort('content-guard', 'the response was blocked')
/** The exact name-only object from the decision record. */
const nameOnly = { name: 'ChunkAbort', message: 'x' }
/** A stronger look-alike: a real Error renamed to ChunkAbort. */
const namedError = Object.assign(new Error('x'), { name: 'ChunkAbort' })
const FALLBACK = 'the content guardrail could not evaluate the response'

describe('one ChunkAbort verifier', () => {
  it('requires the class instance, not just the name', () => {
    expect(isChunkAbort(realAbort)).toBe(true)
    expect(isChunkAbort(nameOnly)).toBe(false)
    expect(isChunkAbort(namedError)).toBe(false)
    expect(isChunkAbort(new Error('upstream reset'))).toBe(false)
  })

  it('classifies a real abort as guardrail and look-alikes as error on the outcome route', () => {
    const scope = bareScope()
    const classify = (error: unknown) => requestOutcomeOf(scope, undefined, error, { consultFacts: false })
    expect(classify(realAbort)).toBe('guardrail')
    expect(classify(nameOnly)).toBe('error')
    expect(classify(namedError)).toBe('error')
  })

  it('classifies a real abort as blocked and look-alikes as unblocked on the governance route', () => {
    expect(blockReason(realAbort)).toBe('the response was blocked')
    expect(blockReason(nameOnly)).toBe(FALLBACK)
    expect(blockReason(namedError)).toBe(FALLBACK)
  })

  it('keeps both routes identical for every value', () => {
    const scope = bareScope()
    const outcomeBlocked = (error: unknown) =>
      requestOutcomeOf(scope, undefined, error, { consultFacts: false }) === 'guardrail'
    const governanceBlocked = (error: unknown) => blockReason(error) !== FALLBACK
    for (const value of [realAbort, nameOnly, namedError]) {
      expect(outcomeBlocked(value)).toBe(governanceBlocked(value))
    }
  })
})
