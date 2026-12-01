// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  addTokenUsage,
  attributionBudgetTags,
  requestedModelOf,
  servedModelOf,
  UsageAccumulator,
} from '../src/usage.ts'
import type { RequestUsage, UsageAttempt } from '../src/usage.ts'

/**
 * Usage attribution.
 *
 * A routed request can be served by a model other than the one the caller
 * named, and a failover can burn tokens on an attempt that never answered.
 * The record has to carry both names and every attempt; the settled `usage`
 * must include a failed attempt's provider-reported tokens without counting the
 * successful attempt twice (D71, D73).
 */

const identity = { requestId: 'req-1', tenant: 'acme', model: 'tier-fast' }

describe('usage attribution', () => {
  it('keeps the legacy fields and derives `model` from the served model', () => {
    const accumulator = new UsageAccumulator()
    accumulator.recordRoute('tier-fast', { model: 'gpt-4o-2026-01-01', provider: 'openai', reason: 'tier' })
    accumulator.observe({ type: 'usage', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } })

    const record = accumulator.settle(identity)

    expect(record.requestedModel).toBe('tier-fast')
    expect(record.servedModel).toBe('gpt-4o-2026-01-01')
    // The legacy field follows the model that ran, so an old reader prices it.
    expect(record.model).toBe('gpt-4o-2026-01-01')
    expect(record.routeReason).toBe('tier')
    expect(record.provider).toBe('openai')
    expect(record.failoverCount).toBe(0)
    expect(record.attempts).toEqual([])
    expect(record.estimated).toBe(false)
    expect(record.usage).toEqual({ inputTokens: 10, outputTokens: 4, totalTokens: 14 })
  })

  it('records usage whether it arrives before or after the terminal finish', () => {
    const before = new UsageAccumulator()
    before.observe({ type: 'usage', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } })
    before.observe({ type: 'finish', reason: 'stop' })
    expect(before.settle(identity).usage).toEqual({ inputTokens: 2, outputTokens: 1, totalTokens: 3 })

    // The OpenAI wire sends the finish chunk first and the usage-only chunk
    // after it. That is not a contract violation, and the block still bills.
    const after = new UsageAccumulator()
    after.observe({ type: 'finish', reason: 'stop' })
    after.observe({ type: 'usage', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } })
    const record = after.settle(identity)
    expect(record.usage).toEqual({ inputTokens: 5, outputTokens: 2, totalTokens: 7 })
    expect(record.estimated).toBe(false)
    expect(record.outcome).toBe('completed')
  })

  it('falls back to the requested model when no route was recorded', () => {
    const accumulator = new UsageAccumulator()
    accumulator.observe({ type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } })
    const record = accumulator.settle(identity)

    expect(record.requestedModel).toBe('tier-fast')
    expect(record.servedModel).toBe('tier-fast')
    expect(record.model).toBe('tier-fast')
    expect(record.routeReason).toBeUndefined()
  })

  it('records a failover and bills the failed attempt without double counting', () => {
    const accumulator = new UsageAccumulator()
    accumulator.recordRoute('tier-fast', { model: 'gpt-4o-2026-01-01', provider: 'openai', reason: 'failover' })
    accumulator.recordAttempt({
      model: 'gpt-4o-2026-01-01',
      provider: 'openai',
      outcome: 'error',
      errorCode: 'upstream_error',
      // The provider only reports usage for the failed attempt in the
      // non-streamed error body; the gateway must not discard it.
      usage: { inputTokens: 50, outputTokens: 0 },
    })
    accumulator.recordAttempt({ model: 'gpt-4o-mini', provider: 'azure', outcome: 'ok' })
    accumulator.observe({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } })

    const record = accumulator.settle(identity)

    expect(record.failoverCount).toBe(1)
    expect(record.attempts).toHaveLength(2)
    expect(record.attempts?.map(attempt => attempt.outcome)).toEqual(['error', 'ok'])
    expect(record.usage).toEqual({ inputTokens: 60, outputTokens: 5 })
    expect(record.estimated).toBe(false)
    expect(accumulator.attempts).toHaveLength(2)
  })

  it('never adds the successful attempt twice when the attempt list repeats its usage', () => {
    const accumulator = new UsageAccumulator()
    const usage = { inputTokens: 10, outputTokens: 5 }
    accumulator.observe({ type: 'usage', usage })
    accumulator.recordAttempt({ model: 'gpt-4o', provider: 'openai', outcome: 'ok', usage })

    expect(accumulator.settle(identity).usage).toEqual(usage)
  })

  it('marks a record with no provider block as estimated, even with attempts', () => {
    const accumulator = new UsageAccumulator()
    accumulator.recordAttempt({ model: 'gpt-4o', provider: 'openai', outcome: 'error', errorCode: 'timeout' })

    const record = accumulator.settle(identity)
    expect(record.estimated).toBe(true)
    expect(record.usage).toEqual({ inputTokens: 0, outputTokens: 0 })
    expect(record.failoverCount).toBe(0)
  })

  it('honours an explicit attempt list and failover count', () => {
    const attempts: readonly UsageAttempt[] = [
      { model: 'a', provider: 'p1', outcome: 'error', usage: { inputTokens: 3, outputTokens: 1 } },
      { model: 'b', provider: 'p2', outcome: 'ok', usage: { inputTokens: 7, outputTokens: 2 } },
    ]
    const accumulator = new UsageAccumulator()
    const record = accumulator.settle({ ...identity, servedModel: 'b', failoverCount: 1, attempts })

    expect(record.servedModel).toBe('b')
    // No stream `usage` frame: the successful attempt's block is the billing
    // truth, plus the failed attempt's tokens.
    expect(record.usage).toEqual({ inputTokens: 10, outputTokens: 3 })
    expect(record.estimated).toBe(false)
  })

  it('keeps the mark()/settle() semantics', () => {
    const accumulator = new UsageAccumulator()
    accumulator.mark('aborted')
    accumulator.mark('guardrail')
    const record = accumulator.settle(identity)
    expect(record.outcome).toBe('aborted')
    expect(record.aborted).toBe(true)
    expect(record.terminatedByGuardrail).toBe(false)
  })

  it('normalizes a pre-attribution row through the accessors', () => {
    const legacy: Pick<RequestUsage, 'model'> = { model: 'gpt-4o' }
    expect(requestedModelOf(legacy)).toBe('gpt-4o')
    expect(servedModelOf(legacy)).toBe('gpt-4o')
    expect(requestedModelOf({ model: 'served', requestedModel: 'asked' })).toBe('asked')
    expect(servedModelOf({ model: 'served', servedModel: 'served' })).toBe('served')
  })

  it('only sums a provider total when both blocks reported one', () => {
    expect(addTokenUsage(
      { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      { inputTokens: 4, outputTokens: 5, totalTokens: 9 },
    )).toEqual({ inputTokens: 5, outputTokens: 7, totalTokens: 12 })

    expect(addTokenUsage(
      { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      { inputTokens: 4, outputTokens: 5 },
    )).toEqual({ inputTokens: 5, outputTokens: 7 })
  })
})

/**
 * 0-N budget tags on the ledger row (D88).
 *
 * The arrays are the v2 shape; the singular fields are first-tag aliases for one
 * format generation, and a reader normalises both through one helper.
 */
describe('budget tag attribution (D88)', () => {
  it('reads the arrays as written', () => {
    expect(attributionBudgetTags({
      budgetTagIds: ['bt-a', 'bt-b'],
      budgetTagNames: ['Team A', 'Team B'],
      budgetTagId: 'bt-a',
      budgetTagName: 'Team A',
    })).toEqual({ ids: ['bt-a', 'bt-b'], names: ['Team A', 'Team B'] })
  })

  it('reads a legacy singular row as a one-element list', () => {
    expect(attributionBudgetTags({ budgetTagId: 'bt-a', budgetTagName: 'Team A' }))
      .toEqual({ ids: ['bt-a'], names: ['Team A'] })
    // A legacy row that never knew a name still names its one id.
    expect(attributionBudgetTags({ budgetTagId: 'bt-a' })).toEqual({ ids: ['bt-a'], names: [] })
  })

  it('keeps ids authoritative when the names were omitted', () => {
    // A v2 row with one unknown name omits the whole list; it must not borrow
    // the alias, which cannot say which tag it belongs to.
    expect(attributionBudgetTags({
      budgetTagIds: ['bt-b', 'bt-a'],
      budgetTagId: 'bt-b',
      budgetTagName: 'Team A',
    })).toEqual({ ids: ['bt-b', 'bt-a'], names: [] })
  })

  it('reads no tags for an unattributed request', () => {
    expect(attributionBudgetTags(undefined)).toEqual({ ids: [], names: [] })
    expect(attributionBudgetTags({ budgetTagId: 'bt-a', budgetTagIds: [] }))
      .toEqual({ ids: ['bt-a'], names: [] })
  })
})
