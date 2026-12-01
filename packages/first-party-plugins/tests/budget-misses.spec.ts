// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import {
  budgetFacts,
  createMemoryErrorSink,
  createMemoryStateService,
  createRequestScope,
  GatewayRuntime,
  setBillingFacts,
  setBudgetReservation,
} from '@aifudogs/gateway-plugin'
import type { BudgetReservation } from '@aifudogs/gateway-plugin'
import { budgetKey, rateLimitKey } from '@aifudogs/gateway-budget'
import type { BudgetSnapshot, RateLimit } from '@aifudogs/gateway-budget'
import { budgetPlugin } from '../src/budget.ts'

/**
 * The `budget` phase's miss paths (D-BILL-6, D-BILL-7).
 *
 * The happy paths live in `budget.spec.ts`. These cases are about what the
 * plugin does when the input is not the one it was written for: a principal
 * with no materialized path, a limit for another org, an exception that only
 * half matches, a state service that answers with a non-Error, and a
 * reservation whose post-reservation totals are missing.
 */

const now = new Date('2026-11-11T12:30:00.000Z')

/** The principal every case starts from: a full path and every target kind. */
const principal: Principal = {
  tenant: 'acme',
  organization: 'acme',
  orgUnitId: 'platform',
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

/** A snapshot containing the limits. */
function snapshot(
  limits: BudgetSnapshot['limits'],
  options: {
    exceptions?: BudgetSnapshot['exceptions']
    rateLimits?: readonly RateLimit[]
    timezones?: Readonly<Record<string, string>>
    tags?: BudgetSnapshot['tags']
  } = {},
): BudgetSnapshot {
  return {
    generation: 1,
    compiledAt: '2026-11-11T10:00:00.000Z',
    timezones: options.timezones ?? { acme: 'UTC' },
    limits,
    ...(options.tags !== undefined ? { tags: options.tags } : {}),
    rateLimits: options.rateLimits ?? [],
    exceptions: options.exceptions ?? [],
  }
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

interface RunOptions {
  state?: ReturnType<typeof createMemoryStateService>
  principal?: Principal
  gate?: (key: string) => Promise<boolean>
}

/** Run the budget phase once with a given snapshot and estimate. */
async function run(
  budget: BudgetSnapshot | undefined,
  estimate: number | { micros: number; tokens: number } | undefined,
  options: RunOptions = {},
): Promise<{ scope: Awaited<ReturnType<typeof createRequestScope>>['scope']; state: ReturnType<typeof createMemoryStateService> }> {
  const state = options.state ?? createMemoryStateService()
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
  runtime.use(budgetPlugin({
    snapshot: () => budget,
    estimate: () => estimate,
    state,
    now: () => now,
    ...(options.gate !== undefined ? { warnGate: options.gate } : {}),
  }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-1',
    tenant: 'acme',
    principal: options.principal ?? principal,
  })
  await runtime.run(handle.scope, request(), ['budget'])
  return { scope: handle.scope, state }
}

/** Run the closing phase to settle, with a priced cost and a usage block. */
async function settle(
  state: ReturnType<typeof createMemoryStateService>,
  scope: Awaited<ReturnType<typeof createRequestScope>>['scope'],
  options: { costMicros?: number; usage?: GatewayRequest['usage'] } = {},
): Promise<void> {
  if (options.costMicros !== undefined) {
    setBillingFacts(scope, { costMicros: options.costMicros, rateCardVersion: 'test', skuId: 'mock' })
  }
  const parsed = options.usage === undefined ? request() : { ...request(), usage: options.usage }
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
  runtime.use(budgetPlugin({ snapshot: () => undefined, estimate: () => undefined, state }))
  await runtime.ready()
  await runtime.run(scope, parsed, ['complete'])
}

describe('the budget phase on inputs it was not written for', () => {
  it('charges only the organization when the principal names no node', async () => {
    // D81/D85: there are no fixed fields to fall back to. A credential that
    // names no node draws on the organization's own budget, and nothing else.
    const { scope, state } = await run(
      snapshot([
        limit({ id: 'lim-tenant', targetId: 'acme' }),
        limit({ id: 'lim-other', targetId: 'platform' }),
      ]),
      100,
      { principal: { tenant: 'acme', path: 'acme', roles: [] } },
    )
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'unit', 'acme', '2026-11-11T10:00'))).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'unit', 'platform', '2026-11-11T10:00'))).toBe(0)
  })

  it('refuses a credential that names a node but carries no path', async () => {
    // D85: the ancestor set comes from the path. Without it the request would
    // be admitted against the root budget only, and the refusal would say
    // nothing about which scope failed.
    await expect(run(
      snapshot([limit({ targetId: 'eng' })]),
      100,
      { principal: { tenant: 'acme', orgUnitId: 'eng', roles: [] } },
    )).rejects.toThrow(/names an org unit but carries no materialized path/)
  })

  it('charges nothing to an empty id: an empty id is not a unit', async () => {
    const { scope, state } = await run(
      snapshot([
        limit({ id: 'lim-tenant', targetId: 'acme' }),
        limit({ id: 'lim-empty', targetId: '' }),
      ]),
      100,
      { principal: { tenant: 'acme', path: 'acme', roles: [] } },
    )
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'unit', '', '2026-11-11T10:00'))).toBe(0)
  })

  it('names a tenant-defined kind in the label, from the credential\'s real path', async () => {
    // D85: the label is rendered from the path the credential carries, so a
    // node of a kind the gateway has never heard of is named the way it
    // exists - and a segment is never rendered as `undefined`.
    const { scope } = await run(
      snapshot([limit({ targetId: 'emea', warnMicros: 100, hardMicros: 1_000 })]),
      100,
      { principal: { tenant: 'acme', orgUnitId: 'emea', path: 'acme/emea', roles: [] } },
    )
    expect(budgetFacts(scope)?.warnings[0]?.header).toBe('scope=acme/emea; remaining=1000; window=2026-11-11T10:00')
  })

  it('names the target kind in a rate-limit refusal', async () => {
    const cases: Array<{ targetKind: RateLimit['targetKind']; targetId: string; rate: Partial<RateLimit>; estimate: { micros: number; tokens: number }; expected: string }> = [
      { targetKind: 'budget_tag', targetId: 'batch', rate: { rpm: 0 }, estimate: { micros: 100, tokens: 0 }, expected: 'RPM budget-tag/batch' },
      { targetKind: 'key', targetId: 'key-1', rate: { rpm: 0 }, estimate: { micros: 100, tokens: 0 }, expected: 'RPM key/key-1' },
      { targetKind: 'principal', targetId: 'service-1', rate: { rpm: 0 }, estimate: { micros: 100, tokens: 0 }, expected: 'RPM principal/service-1' },
      { targetKind: 'unit', targetId: 'eng', rate: { tpm: 10 }, estimate: { micros: 100, tokens: 500 }, expected: 'TPM unit/eng' },
      { targetKind: 'unit', targetId: 'eng', rate: { rpm: 5, tpm: 10 }, estimate: { micros: 100, tokens: 500 }, expected: 'RPM/TPM unit/eng' },
    ]
    for (const testCase of cases) {
      await expect(run(
        snapshot([], { rateLimits: [rate({ targetKind: testCase.targetKind, targetId: testCase.targetId, ...testCase.rate })] }),
        testCase.estimate,
      )).rejects.toMatchObject({ code: 'rate_limited', details: { scope: testCase.expected } })
    }
  })

  it('ignores a limit that belongs to another org or another target', async () => {
    const { scope, state } = await run(
      snapshot(
        [limit({ id: 'lim-globex', orgId: 'globex' }), limit({ id: 'lim-acme' })],
        { rateLimits: [rate({ id: 'rate-globex', orgId: 'globex', rpm: 1 }), rate({ id: 'rate-other', targetId: 'someone-else', rpm: 1 }), rate({ id: 'rate-acme', rpm: 1 })] },
      ),
      100,
    )
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(budgetKey('globex', '5hour', 'unit', 'eng', '2026-11-11T10:00'))).toBe(0)
    expect(state.used(budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00'))).toBe(100)
    // Exactly one rate limit was charged: the one that matches org and target.
    expect(state.used(rateLimitKey('acme', 'rpm', 'unit', 'eng', now))).toBe(1)
  })

  it('applies an exception only when org, kind, target and window all match', async () => {
    const active = {
      id: 'ex-1',
      orgId: 'acme',
      targetKind: 'unit' as const,
      targetId: 'eng',
      window: '5hour' as const,
      extraMicros: 1_000,
      expiresAt: '2026-11-11T14:00:00.000Z',
      createdAt: '2026-11-11T10:00:00.000Z',
    }
    const warnLimit = limit({ warnMicros: 100, hardMicros: 1_000 })
    const mismatches = [
      { ...active, orgId: 'globex' },
      { ...active, targetKind: 'key' as const },
      { ...active, targetId: 'platform' },
      { ...active, window: 'daily' as const },
    ]
    for (const exception of mismatches) {
      const { scope } = await run(snapshot([warnLimit], { exceptions: [exception] }), 100)
      // The headroom is the limit alone: the half-matching exception added
      // nothing, and nothing has settled yet, so the whole limit remains.
      expect(budgetFacts(scope)?.warnings[0]?.remainingMicros).toBe(1_000)
    }
    // The full match raises both bounds by the exception's 1_000: the 1_000
    // hard limit becomes 2_000. The 1_100 is this request's reservation, not
    // settled spend, so the warning reports the whole raised limit.
    const { scope } = await run(snapshot([warnLimit], { exceptions: [active] }), 1_100)
    expect(budgetFacts(scope)?.warnings[0]?.remainingMicros).toBe(2_000)
  })

  it('reads the window in UTC when the snapshot names no timezone for the tenant', async () => {
    const { scope, state } = await run(
      snapshot([limit({ hardMicros: 10_000 })], { timezones: {} }),
      100,
    )
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00'))).toBe(100)
  })

  it('emits the warning once per window through the default gate', async () => {
    const state = createMemoryStateService()
    const budget = snapshot([limit({ warnMicros: 100, hardMicros: 1_000 })])
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
    runtime.use(budgetPlugin({ snapshot: () => budget, estimate: () => 100, state, now: () => now }))
    await runtime.ready()
    const first = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(first.scope, request(), ['budget'])
    const second = await createRequestScope(ctx, { requestId: 'req-2', tenant: 'acme', principal })
    await runtime.run(second.scope, request(), ['budget'])
    expect(budgetFacts(first.scope)?.warnings).toHaveLength(1)
    expect(budgetFacts(second.scope)?.warnings).toHaveLength(0)
  })

  it('does nothing when the snapshot getter has no generation', async () => {
    const { scope } = await run(undefined, 100)
    expect(budgetFacts(scope)).toBeUndefined()
  })

  it('claims no warning when the state reports no post-reservation totals', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async (): Promise<BudgetReservation> => ({ id: 'res_1', scope: 'x', amount: 100, settled: false })
    const { scope } = await run(snapshot([limit({ warnMicros: 100, hardMicros: 1_000 })]), 100, { state })
    // Without a used total the threshold cannot be shown to be crossed.
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(budgetFacts(scope)?.warnings).toHaveLength(0)
  })

  it('records a non-Error state failure as its string form', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async () => {
      throw 'socket hang up'
    }
    await expect(run(snapshot([limit({ hardMicros: 10_000 })]), 100, { state })).rejects.toMatchObject({
      code: 'unavailable',
      status: 503,
      details: { dependency: 'budget-state', cause: 'socket hang up' },
    })
  })

  it('rethrows a typed state error that is not a budget refusal', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async () => {
      throw new GatewayError('unavailable', 'the counter store is down')
    }
    await expect(run(snapshot([limit({ hardMicros: 10_000 })]), 100, { state })).rejects.toMatchObject({
      code: 'unavailable',
      message: 'the counter store is down',
    })
  })

  it('names the first budget when the refusal carries no scope', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async () => {
      throw new GatewayError('budget_exceeded', 'insufficient headroom')
    }
    await expect(run(snapshot([limit({ hardMicros: 100 })]), 500, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      status: 402,
      message: expect.stringContaining('the budget for "acme/eng"'),
      details: { targetKind: 'unit', targetId: 'eng', scope: 'acme/eng' },
    })
  })

  it('rethrows an unattributable refusal unchanged when there is no spend target', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async () => {
      throw new GatewayError('budget_exceeded', 'the counter refused for its own reason', { scope: 'nowhere' })
    }
    await expect(run(snapshot([], { rateLimits: [rate({ rpm: 5 })] }), 100, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      message: 'the counter refused for its own reason',
      details: { scope: 'nowhere' },
    })
  })

  it('keeps the admitted request counted when an RPM reservation settles', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(
      snapshot([], { rateLimits: [rate({ rpm: 5, tpm: 1_000 })] }),
      { micros: 100, tokens: 500 },
      { state },
    )
    const rpm = rateLimitKey('acme', 'rpm', 'unit', 'eng', now)
    const tpm = rateLimitKey('acme', 'tpm', 'unit', 'eng', now)
    expect(state.used(rpm)).toBe(1)
    expect(state.used(tpm)).toBe(500)
    await settle(state, scope, { costMicros: 250, usage: { inputTokens: 100, outputTokens: 200 } })
    // RPM settles by zero: the request was admitted and stays counted. TPM is
    // replaced by the tokens the provider reported.
    expect(state.used(rpm)).toBe(1)
    expect(state.used(tpm)).toBe(300)
  })

  it('settles a reservation that names no counters without touching the state', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([limit({ hardMicros: 10_000 })]), 100, { state })
    const deltas: Array<Record<string, number>> = []
    state.settleByKey = async (_reservation, byKey) => {
      deltas.push({ ...byKey })
    }
    // A state service may return a settled total with no per-counter detail to
    // reconcile; the settlement must then be a no-op rather than a guess.
    setBudgetReservation(scope, { id: 'res_1', scope: 'unit/eng', amount: 100, settled: false })
    await settle(state, scope, { costMicros: 250 })
    expect(deltas).toEqual([{}])
  })

  it('records the budget tag name at request time, and omits it without a tag', async () => {
    const tagged = await run(
      snapshot([limit({ targetId: 'eng' })], { tags: [{ orgId: 'acme', id: 'batch', name: 'Batch jobs' }] }),
      100,
    )
    expect(budgetFacts(tagged.scope)?.budgetTagName).toBe('Batch jobs')

    const untagged = await run(
      snapshot([limit({ targetId: 'eng' })]),
      100,
      { principal: { tenant: 'acme', orgUnitId: 'platform', path: 'acme/eng/platform', roles: [] } },
    )
    expect(budgetFacts(untagged.scope)?.reservedMicros).toBe(100)
    expect(budgetFacts(untagged.scope)).not.toHaveProperty('budgetTagName')
  })
})
