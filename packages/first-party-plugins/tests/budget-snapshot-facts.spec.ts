// SPDX-License-Identifier: Apache-2.0
/**
 * Per-snapshot budget facts are built once, not per request (F-fix B).
 *
 * The `budget` phase used to scan `snapshot.exceptions` once per spend limit and
 * render each target's label on every request, even though a label is read only
 * on a refusal or a warning. These are counter proofs, not timers: an exceptions
 * getter counts how often the array is walked, and the label renderers are
 * wrapped to count how often they run. Admitted requests must trigger neither;
 * a refusal or warning must still name today's exact label.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import {
  budgetFacts,
  createMemoryErrorSink,
  createMemoryStateService,
  createRequestScope,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import { budgetKey } from '@aifudogs/gateway-budget'
import type { BudgetException, BudgetSnapshot, RateLimit } from '@aifudogs/gateway-budget'

/** Label-renderer call counters, hoisted so the mock factory can see them. */
const counters = vi.hoisted(() => ({
  spendLabels: 0,
  rateLabels: 0,
}))

vi.mock('@aifudogs/gateway-budget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aifudogs/gateway-budget')>()
  return {
    ...actual,
    spendLabel: (...args: Parameters<typeof actual.spendLabel>): string => {
      counters.spendLabels += 1
      return actual.spendLabel(...args)
    },
    rateLabel: (...args: Parameters<typeof actual.rateLabel>): string => {
      counters.rateLabels += 1
      return actual.rateLabel(...args)
    },
  }
})

import { budgetPlugin } from '../src/budget.ts'

const now = new Date('2026-11-11T12:30:00.000Z')

const principal: Principal = {
  tenant: 'acme',
  organization: 'acme',
  department: 'eng',
  team: 'platform',
  path: 'acme/eng/platform',
  budgetTagId: 'batch',
  keyId: 'key-1',
  principalId: 'service-1',
  roles: [],
}

/** A limit on a target. */
function limit(overrides: Partial<BudgetSnapshot['limits'][number]>): BudgetSnapshot['limits'][number] {
  return {
    id: 'lim-1',
    orgId: 'acme',
    targetKind: 'unit',
    targetId: 'eng',
    window: '5hour',
    hardMicros: 1_000_000,
    anchorAt: '2026-11-11T10:00:00.000Z',
    createdAt: '2026-11-11T09:37:00.000Z',
    ...overrides,
  }
}

/** A rate limit on a target. */
function rate(overrides: Partial<RateLimit>): RateLimit {
  return {
    id: 'rate-1',
    orgId: 'acme',
    targetKind: 'unit',
    targetId: 'eng',
    createdAt: '2026-11-11T09:37:00.000Z',
    ...overrides,
  }
}

/** An exception extending a target's headroom. */
function exception(overrides: Partial<BudgetException>): BudgetException {
  return {
    id: 'ex-1',
    orgId: 'acme',
    targetKind: 'unit',
    targetId: 'eng',
    window: '5hour',
    extraMicros: 1_000,
    expiresAt: '2026-11-11T14:00:00.000Z',
    createdAt: '2026-11-11T10:00:00.000Z',
    ...overrides,
  }
}

/** A snapshot whose exception array reports how often it is walked. */
function countedSnapshot(
  limits: BudgetSnapshot['limits'],
  exceptions: readonly BudgetException[] = [],
  rateLimits: readonly RateLimit[] = [],
): { snapshot: BudgetSnapshot; scans: () => number } {
  let scans = 0
  const actualExceptions = exceptions
  const snapshot: BudgetSnapshot = {
    generation: 1,
    compiledAt: '2026-11-11T10:00:00.000Z',
    timezones: { acme: 'UTC' },
    limits,
    rateLimits,
    get exceptions() {
      scans += 1
      return actualExceptions
    },
  }
  return { snapshot, scans: () => scans }
}

/** A request the runtime can run. */
function request(): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'hello' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
  }
}

/** Run the budget phase once with a given snapshot and estimate. */
async function run(
  budget: BudgetSnapshot,
  estimate: number,
  options: { state?: ReturnType<typeof createMemoryStateService> } = {},
): Promise<Awaited<ReturnType<typeof createRequestScope>>['scope']> {
  const state = options.state ?? createMemoryStateService()
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
  runtime.use(budgetPlugin({ snapshot: () => budget, estimate: () => estimate, state, now: () => now }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  await runtime.run(handle.scope, request(), ['budget'])
  return handle.scope
}

describe('per-snapshot budget facts', () => {
  it('N admitted requests against one snapshot scan no exceptions and resolve no labels', async () => {
    const { snapshot, scans } = countedSnapshot(
      [
        limit({ id: 'lim-eng', targetId: 'eng', hardMicros: 1_000_000 }),
        limit({ id: 'lim-key', targetKind: 'key', targetId: 'key-1', hardMicros: 1_000_000 }),
        rate({ id: 'rate-eng', rpm: 1_000 }),
      ],
      [exception({ id: 'ex-eng' })],
    )
    const state = createMemoryStateService()

    // One warm-up request builds the snapshot's exception lookup once.
    await run(snapshot, 100, { state })
    expect(scans()).toBe(1)

    counters.spendLabels = 0
    counters.rateLabels = 0

    const N = 5
    for (let i = 0; i < N; i += 1) {
      const scope = await run(snapshot, 100, { state })
      expect(budgetFacts(scope)?.reservedMicros).toBe(100)
      expect(budgetFacts(scope)?.warnings).toHaveLength(0)
    }

    // The counter number: zero exception scans and zero label resolutions
    // across all N admitted requests; the index is still the single build.
    expect(scans()).toBe(1)
    expect(counters.spendLabels).toBe(0)
    expect(counters.rateLabels).toBe(0)
  })

  it('a refused spend request still carries today’s exact label', async () => {
    const { snapshot } = countedSnapshot([limit({ id: 'lim-eng', hardMicros: 100 })], [])
    const state = createMemoryStateService()
    // The 100-micro window is full, so the request is refused rather than
    // clamped to a zero grant.
    await state.reserveMany([{
      key: budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00'),
      dimension: 'spend',
      amount: 100,
    }], 100)
    await expect(run(snapshot, 150, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      message: 'the budget for "acme/eng" has no headroom for 5hour',
      details: expect.objectContaining({ scope: 'acme/eng', targetKind: 'unit', targetId: 'eng' }),
    })
  })

  it('a refused rate request still carries today’s exact label', async () => {
    const { snapshot } = countedSnapshot([], [], [rate({ id: 'rate-eng', rpm: 1 })])
    const state = createMemoryStateService()
    await run(snapshot, 100, { state })
    await expect(run(snapshot, 100, { state })).rejects.toMatchObject({
      code: 'rate_limited',
      message: 'the rate limit "RPM unit/eng" has no headroom for this minute',
      details: expect.objectContaining({ scope: 'RPM unit/eng' }),
    })
  })

  it('a warning still carries today’s exact label', async () => {
    const { snapshot } = countedSnapshot([limit({ id: 'lim-eng', warnMicros: 100, hardMicros: 1_000 })], [])
    const scope = await run(snapshot, 100)
    expect(budgetFacts(scope)?.warnings).toEqual([
      expect.objectContaining({
        scope: 'acme/eng',
        header: 'scope=acme/eng; remaining=1000; window=2026-11-11T10:00',
      }),
    ])
  })
})
