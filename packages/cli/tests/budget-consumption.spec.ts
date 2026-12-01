// SPDX-License-Identifier: Apache-2.0
/**
 * The console's Spent bar reads the data plane's live reservation counters.
 * The key arithmetic must be byte-identical to the budget phase's, and a
 * missing snapshot must stay a named state rather than a fabricated zero.
 */

import { describe, expect, it } from 'vitest'
import { budgetKey } from '@aifudogs/gateway-budget'
import type { BudgetSnapshot } from '@aifudogs/gateway-budget'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import { liveBudgetConsumption } from '../src/budget-consumption.ts'

const AT = new Date('2026-11-18T13:00:00.000Z')

const snapshot: BudgetSnapshot = {
  generation: 6,
  compiledAt: AT.toISOString(),
  timezones: { default: 'UTC' },
  tags: [],
  limits: [{
    id: 'lim_gemma',
    orgId: 'default',
    targetKind: 'budget_tag',
    targetId: 'gemma',
    window: 'daily',
    warnMicros: 150000,
    hardMicros: 300000,
    anchorAt: '2026-11-18T00:00:00.000Z',
    createdAt: '2026-11-18T00:00:00.000Z',
  }],
  exceptions: [],
}

describe('live budget consumption (data plane → console catalog)', () => {
  it('reads the exact counter the budget phase reserves', async () => {
    const state = createMemoryStateService()
    const key = budgetKey('default', 'daily', 'budget_tag', 'gemma', '2026-11-18')
    await state.reserve(key, 214800)

    const view = await liveBudgetConsumption({ snapshot, state, at: AT })
    expect(view).not.toBeNull()
    expect(view?.source).toBe('live')
    expect(view?.timezone).toBe('UTC')
    expect(view?.computedAt).toBe(AT.toISOString())
    expect(view?.entries).toEqual([{
      targetKind: 'budget_tag',
      targetId: 'gemma',
      window: 'daily',
      windowStart: '2026-11-18',
      spentMicros: 214800,
      requests: 0,
    }])
  })

  it('reports an empty window without inventing spend', async () => {
    const view = await liveBudgetConsumption({ snapshot, state: createMemoryStateService(), at: AT })
    expect(view?.entries[0]?.spentMicros).toBe(0)
  })

  it('is absent when no verified snapshot is loaded', async () => {
    expect(await liveBudgetConsumption({ snapshot: undefined, state: createMemoryStateService(), at: AT })).toBeNull()
  })
})
