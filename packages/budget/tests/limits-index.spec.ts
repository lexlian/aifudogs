// SPDX-License-Identifier: Apache-2.0
/**
 * The snapshot is indexed once per generation.
 *
 * The `budget` phase used to filter every limit in the fleet's snapshot on every
 * request and re-find the budget tag's name by scanning. The snapshot is
 * immutable per generation and swapped by reference, so the object is the
 * generation: `budgetIndexFor()` memoises on it, and an identity check is the
 * build-once property — no invalidation logic, no timer, no counter to trust.
 */

import { describe, expect, it } from 'vitest'
import { budgetIndexFor, buildBudgetIndex } from '../src/limits-index.ts'
import type { BudgetLimit, BudgetSnapshot, RateLimit } from '../src/snapshot.ts'

/** A limit for one target. */
function limit(overrides: Partial<BudgetLimit> & Pick<BudgetLimit, 'targetKind' | 'targetId'>): BudgetLimit {
  return {
    id: `lim-${overrides.targetKind}-${overrides.targetId}`,
    orgId: 'acme',
    window: 'monthly',
    anchorAt: '2026-11-01T00:00:00.000Z',
    createdAt: '2026-11-01T00:00:00.000Z',
    hardMicros: 1_000,
    ...overrides,
  }
}

/** A rate limit for one target. */
function rate(overrides: Partial<RateLimit> & Pick<RateLimit, 'targetKind' | 'targetId'>): RateLimit {
  return {
    id: `rate-${overrides.targetKind}-${overrides.targetId}`,
    orgId: 'acme',
    rpm: 10,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  }
}

/** A snapshot over the given limits. */
function snapshot(limits: readonly BudgetLimit[], rateLimits: readonly RateLimit[] = []): BudgetSnapshot {
  return {
    generation: 1,
    compiledAt: '2026-11-01T00:00:00.000Z',
    timezones: { acme: 'UTC' },
    tags: [{ orgId: 'acme', id: 'batch', name: 'Batch jobs' }],
    limits,
    rateLimits,
    exceptions: [],
  }
}

describe('budgetIndexFor', () => {
  it('builds one index per snapshot object', () => {
    const one = snapshot([limit({ targetKind: 'unit', targetId: 'eng' })])
    expect(budgetIndexFor(one)).toBe(budgetIndexFor(one))
    // A reload swaps the reference; the same content in a new object is a new
    // generation and must not reuse the old index.
    const two = snapshot([limit({ targetKind: 'unit', targetId: 'eng' })])
    expect(budgetIndexFor(two)).not.toBe(budgetIndexFor(one))
  })

  it('answers the same questions as the scan it replaces', () => {
    const index = buildBudgetIndex(snapshot([
      limit({ targetKind: 'unit', targetId: 'eng' }),
      limit({ targetKind: 'budget_tag', targetId: 'batch' }),
      limit({ targetKind: 'unit', targetId: 'eng', orgId: 'globex' }),
    ], [rate({ targetKind: 'key', targetId: 'k1' })]))

    const identities = [
      { kind: 'unit' as const, id: 'eng' },
      { kind: 'budget_tag' as const, id: 'batch' },
    ]
    expect(index.spendLimits('acme', identities).map(entry => entry.id)).toEqual([
      'lim-unit-eng',
      'lim-budget_tag-batch',
    ])
    // Another organization's limit for the same unit is not the tenant's.
    expect(index.spendLimits('globex', identities).map(entry => entry.id)).toEqual(['lim-unit-eng'])
    expect(index.rateLimits('acme', [{ kind: 'key', id: 'k1' }]).map(entry => entry.id)).toEqual(['rate-key-k1'])
    expect(index.rateLimits('acme', [{ kind: 'key', id: 'k2' }])).toEqual([])
  })

  it('preserves the snapshot order regardless of identity order', () => {
    // The refusal names the first match when the store reports a key it cannot
    // map, so the order must be the snapshot's, not the ancestor walk's.
    const index = buildBudgetIndex(snapshot([
      limit({ id: 'second', targetKind: 'unit', targetId: 'platform' }),
      limit({ id: 'first', targetKind: 'unit', targetId: 'eng' }),
    ]))
    expect(index.spendLimits('acme', [
      { kind: 'unit', id: 'platform' },
      { kind: 'unit', id: 'eng' },
    ]).map(entry => entry.id)).toEqual(['second', 'first'])
    // ... and the same answer when the identities arrive the other way round.
    expect(index.spendLimits('acme', [
      { kind: 'unit', id: 'eng' },
      { kind: 'unit', id: 'platform' },
    ]).map(entry => entry.id)).toEqual(['second', 'first'])
  })

  it('resolves a budget tag name from the snapshot, not the current registry', () => {
    const index = buildBudgetIndex(snapshot([]))
    expect(index.tagName('acme', 'batch')).toBe('Batch jobs')
    expect(index.tagName('acme', 'gone')).toBeUndefined()
    expect(index.tagName('globex', 'batch')).toBeUndefined()
  })

  it('tolerates a snapshot written before rate limits existed', () => {
    const legacy = snapshot([limit({ targetKind: 'unit', targetId: 'eng' })])
    const withoutRates = { ...legacy, rateLimits: undefined } as BudgetSnapshot
    expect(buildBudgetIndex(withoutRates).rateLimits('acme', [{ kind: 'unit', id: 'eng' }])).toEqual([])
  })
})
