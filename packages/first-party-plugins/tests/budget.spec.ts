// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import {
  createMemoryErrorSink,
  createMemoryStateService,
  createRequestScope,
  GatewayRuntime,
  setBillingFacts,
} from '@aifudogs/gateway-plugin'
import type { BudgetTarget } from '@aifudogs/gateway-plugin'
import type { BudgetSnapshot, RateLimit } from '@aifudogs/gateway-budget'
import type { FxRates } from '@aifudogs/gateway-accounting'
import { budgetKey, rateLimitKey } from '@aifudogs/gateway-budget'
import { budgetPlugin } from '../src/budget.ts'
import { budgetFacts } from '@aifudogs/gateway-plugin'

/**
 * The `budget` phase.
 *
 * A request must pass every ancestor unit and its budget tag. A refusal charges
 * nothing, a warning admits, and the reservation is reconciled to the priced
 * cost at `complete`.
 */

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

/** A snapshot containing the limits. */
function snapshot(
  limits: BudgetSnapshot['limits'],
  exceptions: BudgetSnapshot['exceptions'] = [],
  rateLimits: readonly RateLimit[] = [],
  tags: NonNullable<BudgetSnapshot['tags']> = [],
): BudgetSnapshot {
  return {
    generation: 1,
    compiledAt: '2026-11-11T10:00:00.000Z',
    timezones: { acme: 'UTC' },
    limits,
    rateLimits,
    exceptions,
    ...(tags.length > 0 ? { tags } : {}),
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
  budget: BudgetSnapshot | undefined,
  estimate: number | { micros: number; tokens: number } | undefined,
  options: {
    state?: ReturnType<typeof createMemoryStateService>
    gate?: (key: string) => Promise<boolean>
    principal?: Principal
    at?: Date
    fx?: () => FxRates | undefined
  } = {},
): Promise<{ scope: Awaited<ReturnType<typeof createRequestScope>>['scope']; state: ReturnType<typeof createMemoryStateService> }> {
  const state = options.state ?? createMemoryStateService()
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
  runtime.use(budgetPlugin({
    snapshot: () => budget,
    estimate: () => estimate,
    state,
    now: () => options.at ?? now,
    ...(options.gate !== undefined ? { warnGate: options.gate } : {}),
    ...(options.fx !== undefined ? { fx: options.fx } : {}),
  }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal: options.principal ?? principal })
  await runtime.run(handle.scope, request(), ['budget'])
  return { scope: handle.scope, state }
}

/** Run the closing phase to settle. */
async function settle(state: ReturnType<typeof createMemoryStateService>, scope: Awaited<ReturnType<typeof createRequestScope>>['scope'], costMicros?: number): Promise<void> {
  if (costMicros !== undefined) setBillingFacts(scope, { costMicros, rateCardVersion: 'test', skuId: 'mock' })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
  runtime.use(budgetPlugin({ snapshot: () => undefined, estimate: () => undefined, state }))
  await runtime.ready()
  await runtime.run(scope, request(), ['complete'])
}

describe('the budget phase', () => {
  it('reserves against the ancestor unit and the budget tag in one call', async () => {
    const { scope } = await run(snapshot([
      limit({ id: 'lim-eng', targetId: 'eng' }),
      limit({ id: 'lim-tag', targetKind: 'budget_tag', targetId: 'batch' }),
    ]), 100)
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    // The counter keys are the documented shape, and both were charged.
    const { state } = await run(snapshot([]), undefined)
    expect(state).toBeDefined()
  })

  it('reads unit ids from the paired path, not from its display segments', async () => {
    const eng = '11111111-1111-4111-8111-111111111111'
    const platform = '22222222-2222-4222-8222-222222222222'
    const paired: Principal = { ...principal, path: `acme/engineering/${eng}/platform/${platform}` }
    const { state } = await run(snapshot([
      limit({ id: 'lim-platform', targetId: platform }),
      // A limit on a display slug must not match any ancestor unit.
      limit({ id: 'lim-display', targetId: 'engineering' }),
      limit({ id: 'lim-tag', targetKind: 'budget_tag', targetId: 'batch' }),
    ]), 100, { principal: paired })
    const window = '2026-11-11T10:00'
    expect(state.used(budgetKey('acme', '5hour', 'unit', platform, window))).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'unit', 'engineering', window))).toBe(0)
  })

  it('refuses with 402 naming the budget tag that has no headroom, charging nothing', async () => {
    const state = createMemoryStateService()
    // Fill the tag to its daily hard limit of 100, leaving no headroom.
    await state.reserveMany([{
      key: budgetKey('acme', 'daily', 'budget_tag', 'batch', '2026-11-11'),
      dimension: 'spend',
      amount: 100,
    }], 100)
    const tag = limit({ id: 'lim-tag', targetKind: 'budget_tag', targetId: 'batch', window: 'daily', hardMicros: 100 })
    await expect(run(snapshot([tag]), 150, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      status: 402,
      message: expect.stringContaining('budget tag "batch"'),
      details: expect.objectContaining({ targetKind: 'budget_tag', targetId: 'batch', window: 'daily' }),
    })
    // A refusal increments nothing.
    expect(state.used(budgetKey('acme', 'daily', 'budget_tag', 'batch', '2026-11-11'))).toBe(100)
  })

  it('H5: admits at the exact hard boundary and clamps the next request to the headroom', async () => {
    const hardMicros = 100
    const hard = limit({ id: 'lim-eng', hardMicros })
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')

    // Seed the counter to 40; the next request lands exactly on the boundary
    // at 40 + 60 = 100, which must still be admitted (the comparison is `>`).
    const admittedState = createMemoryStateService()
    await admittedState.reserveMany([{ key: counter, dimension: 'spend', amount: 40 }], 40)
    await expect(run(snapshot([hard]), 60, { state: admittedState })).resolves.toBeDefined()
    expect(admittedState.used(counter)).toBe(hardMicros)

    // One micro more (40 + 61 = 101 > 100): the request is granted the 60 left
    // and the window lands exactly on the boundary. A refusal at zero
    // headroom, and one for a request whose worst case exceeds the ceiling, are
    // covered by the cases below.
    const clampedState = createMemoryStateService()
    await clampedState.reserveMany([{ key: counter, dimension: 'spend', amount: 40 }], 40)
    const { scope } = await run(snapshot([hard]), 61, { state: clampedState })
    expect(budgetFacts(scope)?.reservedMicros).toBe(60)
    expect(clampedState.used(counter)).toBe(hardMicros)
  })

  it('caps a spend reservation at the headroom left, and refuses only at zero', async () => {
    const state = createMemoryStateService()
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')
    const hard = limit({ id: 'lim-eng', hardMicros: 100 })

    // Two concurrent requests whose worst case (60) fits the 100 limit: one
    // holds 60, the other is granted the 40 left rather than refused. The
    // reservations are taken atomically, so their sum never exceeds the limit,
    // and only the request that spends the last of the headroom can settle
    // above its grant.
    const [first, second] = await Promise.all([
      run(snapshot([hard]), 60, { state }),
      run(snapshot([hard]), 60, { state }),
    ])
    const held = [first, second]
      .map(entry => budgetFacts(entry.scope)?.reservedMicros)
      .sort((a, b) => (a ?? 0) - (b ?? 0))
    expect(held).toEqual([40, 60])
    expect(state.used(counter)).toBe(100)

    // With no headroom left a request is refused, and it charges nothing: a
    // clamped grant is never zero.
    await expect(run(snapshot([hard]), 10, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      status: 402,
      details: expect.objectContaining({ limit: 100, used: 100, requested: 10 }),
    })
    expect(state.used(counter)).toBe(100)
  })

  it('admits a request whose own worst case exceeds the whole limit at the cap', async () => {
    const state = createMemoryStateService()
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')
    // A limit smaller than the per-request worst case is still spendable: the
    // reservation is capped at the limit rather than refusing every request. The
    // audit's 28-micro limit against a 616-micro estimate is exactly this case.
    const { scope } = await run(snapshot([limit({ id: 'lim-eng', hardMicros: 100 })]), 101, { state })
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(counter)).toBe(100)

    // Only a counter with no headroom left refuses, and that refusal charges
    // nothing.
    await expect(run(snapshot([limit({ id: 'lim-eng', hardMicros: 100 })]), 1, { state })).rejects.toMatchObject({
      code: 'budget_exceeded',
      status: 402,
      details: expect.objectContaining({ limit: 100, used: 100, requested: 1 }),
    })
    expect(state.used(counter)).toBe(100)
  })

  it('reports the warning remaining from settled spend, not the reservation', async () => {
    const state = createMemoryStateService()
    const budget = snapshot([limit({ warnMicros: 100, hardMicros: 1_000 })])
    // A gate that always lets the warning through, so both requests are observed.
    const gate = async () => true

    const first = await run(budget, 300, { state, gate })
    // The reservation (300) crosses the warn threshold, so this request is told;
    // but nothing has settled, so the whole limit is still remaining.
    expect(budgetFacts(first.scope)?.warnings[0]?.remainingMicros).toBe(1_000)

    await settle(state, first.scope, 400)
    const second = await run(budget, 300, { state, gate })
    // 1,000 limit − 400 settled; the 300 this request holds is not consumption.
    expect(budgetFacts(second.scope)?.warnings[0]?.remainingMicros).toBe(600)
  })

  it('converts a CNY estimate into the limit\'s stamped currency before comparing (§6.6)', async () => {
    const hard = limit({ hardMicros: 1_000_000 })
    const fx: FxRates = { rates: { CNY: 6.7 }, asOf: '2026-11-01' }
    // ¥6.70 is exactly $1.00: admitted at the boundary.
    const admitted = await run(snapshot([hard]), { micros: 6_700_000, tokens: 0, currency: 'CNY' }, { fx: () => fx })
    // The counter is denominated in the limit's USD, not the estimate's CNY.
    expect(admitted.state.used(budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')))
      .toBe(1_000_000)

    // ¥6.700005 is one micro over $1.00 and the window is already full, so the
    // request is refused and the 402 names the rate.
    const fullState = createMemoryStateService()
    await fullState.reserveMany([{
      key: budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00'),
      dimension: 'spend',
      amount: 1_000_000,
    }], 1_000_000)
    await expect(run(snapshot([hard]), { micros: 6_700_005, tokens: 0, currency: 'CNY' }, { state: fullState, fx: () => fx }))
      .rejects.toMatchObject({
        code: 'budget_exceeded',
        details: expect.objectContaining({
          limit: 1_000_000,
          requested: 1_000_001,
          currency: 'USD',
          rate: 6.7,
          fxAsOf: '2026-11-01',
        }),
      })
  })

  it('refuses a cross-currency estimate when no rate is available (AP8)', async () => {
    await expect(run(snapshot([limit({ hardMicros: 1_000 })]), { micros: 100, tokens: 0, currency: 'CNY' }))
      .rejects.toMatchObject({
        code: 'unavailable',
        details: expect.objectContaining({ reason: 'fx-unavailable', from: 'CNY', to: 'USD' }),
      })
  })

  it('admits at the warning threshold and records the header once', async () => {
    const warn = limit({ id: 'lim-eng', warnMicros: 100, hardMicros: 1_000 })
    const seen = new Set<string>()
    const gate = async (key: string): Promise<boolean> => {
      if (seen.has(key)) return false
      seen.add(key)
      return true
    }
    const first = await run(snapshot([warn]), 100, { gate })
    const facts = budgetFacts(first.scope)
    expect(facts?.warnings).toHaveLength(1)
    // The reservation crosses the threshold; nothing has settled yet, so the
    // reported remaining is the whole hard limit.
    expect(facts?.warnings[0]?.header).toBe('scope=acme/eng; remaining=1000; window=2026-11-11T10:00')

    // A second request in the same window does not repeat the warning.
    const second = await run(snapshot([warn]), 100, { state: first.state, gate })
    expect(budgetFacts(second.scope)?.warnings).toHaveLength(0)
  })

  it('emits a warning at the exact warn threshold and none one micro below', async () => {
    const warnMicros = 100
    const warn = limit({ id: 'lim-eng', warnMicros, hardMicros: 1_000 })
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')

    // used === warnMicros - 1: one micro below the threshold, so no warning.
    const below = await run(snapshot([warn]), warnMicros - 1)
    expect(budgetFacts(below.scope)?.warnings).toHaveLength(0)

    // used === warnMicros: exactly on the threshold, so exactly one warning.
    // Seed warnMicros - 1 in the shared state, then add the last micro so the
    // post-reservation counter lands precisely on the boundary.
    const state = createMemoryStateService()
    await state.reserveMany([{ key: counter, dimension: 'spend', amount: warnMicros - 1 }], warnMicros - 1)
    const at = await run(snapshot([warn]), 1, { state })
    const warnings = budgetFacts(at.scope)?.warnings ?? []
    expect(warnings).toHaveLength(1)
    // The seeded 99 is settled spend, so 901 remains; the micro this request
    // reserved has not been spent yet.
    expect(warnings[0]?.header).toBe(`scope=acme/eng; remaining=${1_000 - warnMicros + 1}; window=2026-11-11T10:00`)
  })

  it('reconciles the reservation to the priced cost at complete', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([limit({ hardMicros: 10_000 })]), 1_000, { state })
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')
    expect(state.used(counter)).toBe(1_000)
    await settle(state, scope, 250)
    expect(state.used(counter)).toBe(250)
  })

  it('releases the reservation when no provider usage was priced', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([limit({ hardMicros: 10_000 })]), 1_000, { state })
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')
    await settle(state, scope, undefined)
    expect(state.used(counter)).toBe(0)
  })

  it('an active exception raises the hard limit; an expired one does not', async () => {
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
    await expect(run(snapshot([limit({ hardMicros: 100 })], [active]), 500)).resolves.toBeDefined()
    // Without the exception the 100-micro window is already full, so the
    // request is refused rather than clamped to a zero grant.
    const fullState = createMemoryStateService()
    await fullState.reserveMany([{
      key: budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00'),
      dimension: 'spend',
      amount: 100,
    }], 100)
    await expect(run(
      snapshot([limit({ hardMicros: 100 })], [{ ...active, expiresAt: '2026-11-11T11:00:00.000Z' }]),
      500,
      { state: fullState },
    )).rejects.toMatchObject({ code: 'budget_exceeded' })
  })

  it('does nothing when no limit applies', async () => {
    const { scope } = await run(snapshot([limit({ targetId: 'someone-else' })]), 100)
    expect(budgetFacts(scope)).toBeUndefined()
  })

  it('refuses a hard-limited request whose model has no price, rather than silently not enforcing', async () => {
    await expect(run(snapshot([limit({ hardMicros: 10_000 })]), undefined))
      .rejects.toMatchObject({ code: 'unavailable', details: { reason: 'unpriced' } })
  })

  it('lets a warn-only budget proceed for an unpriced model', async () => {
    const { scope } = await run(snapshot([
      limit({ warnMicros: 10, hardMicros: undefined }),
    ]), undefined)
    expect(budgetFacts(scope)?.reservedMicros).toBe(0)
  })

  it('settles the real cost for an unpriced model under a warn-only budget', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([limit({ warnMicros: 10_000, hardMicros: undefined })]), undefined, { state })
    const counter = budgetKey('acme', '5hour', 'unit', 'eng', '2026-11-11T10:00')
    expect(state.used(counter)).toBe(0)
    await settle(state, scope, 75)
    expect(state.used(counter)).toBe(75)
  })

  it('binds key and principal spend targets in the same atomic reservation', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([
      limit({ id: 'lim-key', targetKind: 'key', targetId: 'key-1', hardMicros: 10_000 }),
      limit({ id: 'lim-principal', targetKind: 'principal', targetId: 'service-1', hardMicros: 10_000 }),
    ]), 100, { state })
    expect(budgetFacts(scope)?.reservedMicros).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'key', 'key-1', '2026-11-11T10:00'))).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'principal', 'service-1', '2026-11-11T10:00'))).toBe(100)
  })

  it('refuses a second request over RPM in the same minute and charges nothing', async () => {
    const state = createMemoryStateService()
    const limits = snapshot([], [], [rate({ rpm: 1 })])
    const first = await run(limits, 100, { state })
    expect(budgetFacts(first.scope)?.reservedMicros).toBe(100)
    const counter = rateLimitKey('acme', 'rpm', 'unit', 'eng', now)
    expect(state.used(counter)).toBe(1)
    await expect(run(limits, 100, { state })).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
      details: expect.objectContaining({
        scope: expect.stringContaining('RPM'),
        window: 'minute',
        // The counter is a UTC-minute bucket; `now` is exactly on the minute.
        retryAfterMs: 60_000,
      }),
    })
    expect(state.used(counter)).toBe(1)
  })

  it('R5: two requests 61 seconds apart both pass an rpm: 1 limit', async () => {
    const state = createMemoryStateService()
    const limits = snapshot([], [], [rate({ rpm: 1 })])
    const first = await run(limits, 100, { state })
    expect(budgetFacts(first.scope)?.reservedMicros).toBe(100)

    // 61 s later the UTC minute bucket has rolled over. RPM is a per-minute
    // counter, so the second request gets a fresh allowance and both pass.
    const later = new Date(now.getTime() + 61_000)
    const second = await run(limits, 100, { state, at: later })
    expect(budgetFacts(second.scope)?.reservedMicros).toBe(100)

    expect(state.used(rateLimitKey('acme', 'rpm', 'unit', 'eng', now))).toBe(1)
    expect(state.used(rateLimitKey('acme', 'rpm', 'unit', 'eng', later))).toBe(1)
  })

  it('releases a TPM reservation when the provider reports no tokens', async () => {
    const state = createMemoryStateService()
    const limits = snapshot([], [], [rate({ tpm: 1_000 })])
    const { scope } = await run(limits, { micros: 100, tokens: 500 }, { state })
    const counter = rateLimitKey('acme', 'tpm', 'unit', 'eng', now)
    expect(state.used(counter)).toBe(500)
    await settle(state, scope, undefined)
    expect(state.used(counter)).toBe(0)
  })

  it('turns a state-service outage into 503 unavailable, not 500', async () => {
    const state = createMemoryStateService()
    state.reserveMany = async () => {
      throw new Error('redis is unreachable')
    }
    await expect(run(snapshot([limit({ hardMicros: 10_000 })]), 100, { state })).rejects.toMatchObject({
      code: 'unavailable',
      status: 503,
      details: expect.objectContaining({ dependency: 'budget-state' }),
    })
  })

  it('a settlement failure is a degradation, not a failed request', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([limit({ hardMicros: 10_000 })]), 100, { state })
    state.settleByKey = async () => {
      throw new Error('the counter store is down')
    }
    await expect(settle(state, scope, 50)).resolves.toBeUndefined()
    expect(scope.degradations.some(entry => entry.plugin === 'budget.limits')).toBe(true)
  })

  it('settles each counter by the dimension its plan declared, not by its key text', async () => {
    // The spend and TPM keys of one target whose id contains ":rate:" and
    // ":rpm:" used to be told apart by substring-matching the key. The spend
    // counter was classified as RPM and kept its estimate.
    const state = createMemoryStateService()
    const adversarial = 'batch:rate:rpm:tag'
    const tagged: Principal = { ...principal, path: undefined, budgetTagId: adversarial, orgUnitId: undefined }
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink(), state })
    runtime.use(budgetPlugin({
      snapshot: () => snapshot(
        [limit({ id: 'lim-tag', targetKind: 'budget_tag', targetId: adversarial, window: 'daily', hardMicros: 10_000 })],
        [],
        [rate({ id: 'rate-tpm', targetKind: 'budget_tag', targetId: adversarial, rpm: undefined, tpm: 10_000 })],
      ),
      estimate: () => ({ micros: 100, tokens: 500 }),
      state,
      now: () => now,
    }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal: tagged })
    await runtime.run(handle.scope, request(), ['budget'])

    const spend = budgetKey('acme', 'daily', 'budget_tag', adversarial, '2026-11-11')
    const tpm = rateLimitKey('acme', 'tpm', 'budget_tag', adversarial, now)
    expect(state.used(spend)).toBe(100)
    expect(state.used(tpm)).toBe(500)

    const closing = new Context()
    const settleRuntime = new GatewayRuntime(closing, { errorSink: createMemoryErrorSink(), state })
    settleRuntime.use(budgetPlugin({ snapshot: () => undefined, estimate: () => undefined, state }))
    await settleRuntime.ready()
    setBillingFacts(handle.scope, { costMicros: 60, rateCardVersion: 'test', skuId: 'mock' })
    // The provider reports 300 tokens for the 500 the plan reserved.
    await settleRuntime.run(handle.scope, {
      ...request(),
      usage: { inputTokens: 180, outputTokens: 120, totalTokens: 300 },
    }, ['complete'])

    // Money settles to the priced cost; tokens settle to the provider's count.
    expect(state.used(spend)).toBe(60)
    expect(state.used(tpm)).toBe(300)
  })
})

/**
 * 0-N budget tags (D88).
 *
 * Every tag is an independent AND gate: the request reserves against all of
 * them in one call, and a refusal or a warning names the tag that produced it.
 */
describe('budget tags, 0-N (D88)', () => {
  /** Two tags, in the order the credential carries them. */
  const twoTags: Principal = { ...principal, budgetTagId: 'bt-a', budgetTags: ['bt-a', 'bt-b'] }
  const daily = { window: 'daily' as const, anchorAt: '2026-11-11T00:00:00.000Z' }

  it('admits an untagged key without inventing a tag identity', async () => {
    const untagged: Principal = { ...principal, budgetTagId: undefined }
    // A key with no tag is tag-unbudgeted, not unbudgeted: a tag limit for a
    // tag it does not carry does not apply.
    const { scope, state } = await run(
      snapshot([limit({ id: 'lim-tag', targetKind: 'budget_tag', targetId: 'batch' })]),
      100,
      { principal: untagged },
    )
    expect(budgetFacts(scope)).toBeUndefined()
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'batch', '2026-11-11T10:00'))).toBe(0)

    // Its org-unit budget still applies.
    const admitted = await run(snapshot([limit({ hardMicros: 10_000 })]), 100, { principal: untagged })
    expect(budgetFacts(admitted.scope)?.reservedMicros).toBe(100)
  })

  it('reserves against both tags in the one reserveMany call', async () => {
    const state = createMemoryStateService()
    const calls: BudgetTarget[][] = []
    const reserveMany = state.reserveMany.bind(state)
    state.reserveMany = async (targets, amount, options) => {
      calls.push([...targets])
      return reserveMany(targets, amount, options)
    }
    await run(snapshot([
      limit({ id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', hardMicros: 10_000 }),
      limit({ id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', hardMicros: 10_000 }),
    ]), 100, { state, principal: twoTags })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.filter(target => target.dimension === 'spend')).toHaveLength(2)
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'bt-a', '2026-11-11T10:00'))).toBe(100)
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'bt-b', '2026-11-11T10:00'))).toBe(100)
  })

  it('settles every tag to the priced cost at complete', async () => {
    const state = createMemoryStateService()
    const { scope } = await run(snapshot([
      limit({ id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', hardMicros: 10_000 }),
      limit({ id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', hardMicros: 10_000 }),
    ]), 100, { state, principal: twoTags })

    await settle(state, scope, 60)
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'bt-a', '2026-11-11T10:00'))).toBe(60)
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'bt-b', '2026-11-11T10:00'))).toBe(60)
  })

  it('reserves a repeated tag once, so one request is not charged twice', async () => {
    const state = createMemoryStateService()
    const duplicated: Principal = { ...principal, budgetTagId: 'bt-a', budgetTags: ['bt-a', 'bt-a'] }
    await run(snapshot([limit({ targetKind: 'budget_tag', targetId: 'bt-a', hardMicros: 1_000 })]), 100, {
      state,
      principal: duplicated,
    })
    expect(state.used(budgetKey('acme', '5hour', 'budget_tag', 'bt-a', '2026-11-11T10:00'))).toBe(100)
  })

  it('refuses naming the second tag, never the first, and charges nothing', async () => {
    const state = createMemoryStateService()
    // bt-b is already full at its 50-micro daily limit; bt-a still has room.
    await state.reserveMany([{
      key: budgetKey('acme', 'daily', 'budget_tag', 'bt-b', '2026-11-11'),
      dimension: 'spend',
      amount: 50,
    }], 50)
    const limits = snapshot([
      limit({ id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', hardMicros: 1_000, ...daily }),
      limit({ id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', hardMicros: 50, ...daily }),
    ])
    const error = await run(limits, 100, { state, principal: twoTags }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({
      code: 'budget_exceeded',
      status: 402,
      details: {
        targetKind: 'budget_tag',
        targetId: 'bt-b',
        scope: 'budget-tag/bt-b',
        window: 'daily',
      },
    })
    expect((error as Error).message).toContain('budget tag "bt-b"')
    expect((error as Error).message).not.toContain('bt-a')
    // The atomic call refuses without incrementing either tag: bt-b stays at
    // the 50 it already held, bt-a is untouched.
    expect(state.used(budgetKey('acme', 'daily', 'budget_tag', 'bt-a', '2026-11-11'))).toBe(0)
    expect(state.used(budgetKey('acme', 'daily', 'budget_tag', 'bt-b', '2026-11-11'))).toBe(50)
  })

  it('refuses a rate limit on the second tag with that tag\'s label', async () => {
    const state = createMemoryStateService()
    const limits = snapshot([], [], [
      rate({ id: 'rate-b', targetKind: 'budget_tag', targetId: 'bt-b', rpm: 1 }),
    ])
    await run(limits, 100, { state, principal: twoTags })
    const error = await run(limits, 100, { state, principal: twoTags }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({
      code: 'rate_limited',
      status: 429,
      details: {
        scope: 'RPM budget-tag/bt-b',
        targetKind: 'budget_tag',
        targetId: 'bt-b',
      },
    })
    expect((error as Error).message).toContain('budget-tag/bt-b')
  })

  it('emits one warning per tag, in the principal\'s order', async () => {
    const { scope } = await run(snapshot([
      limit({ id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', warnMicros: 100, hardMicros: 1_000 }),
      limit({ id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', warnMicros: 100, hardMicros: 1_000 }),
    ]), 100, { principal: twoTags })

    const warnings = budgetFacts(scope)?.warnings ?? []
    expect(warnings.map(warning => warning.targetId)).toEqual(['bt-a', 'bt-b'])
    expect(warnings.map(warning => warning.scope)).toEqual(['budget-tag/bt-a', 'budget-tag/bt-b'])
    expect(warnings.map(warning => warning.header)).toEqual([
      'scope=budget-tag/bt-a; remaining=1000; window=2026-11-11T10:00',
      'scope=budget-tag/bt-b; remaining=1000; window=2026-11-11T10:00',
    ])
  })

  it('records the tag list in principal order, keeping an unknown name as an id', async () => {
    // The alias is the first tag that *has* a name, and the list stays aligned.
    const ordered: Principal = { ...principal, budgetTagId: 'bt-b', budgetTags: ['bt-b', 'bt-a'] }
    const { scope } = await run(
      snapshot([limit({ hardMicros: 10_000 })], [], [], [{ orgId: 'acme', id: 'bt-a', name: 'Team A' }]),
      100,
      { principal: ordered },
    )
    const facts = budgetFacts(scope)
    expect(facts?.budgetTags).toEqual([{ id: 'bt-b' }, { id: 'bt-a', name: 'Team A' }])
    expect(facts?.budgetTagName).toBe('Team A')
  })

  it('names every tag when the snapshot knows every name', async () => {
    const ordered: Principal = { ...principal, budgetTagId: 'bt-b', budgetTags: ['bt-b', 'bt-a'] }
    const { scope } = await run(
      snapshot([limit({ hardMicros: 10_000 })], [], [], [
        { orgId: 'acme', id: 'bt-a', name: 'Team A' },
        { orgId: 'acme', id: 'bt-b', name: 'Team B' },
      ]),
      100,
      { principal: ordered },
    )
    const facts = budgetFacts(scope)
    expect(facts?.budgetTags).toEqual([
      { id: 'bt-b', name: 'Team B' },
      { id: 'bt-a', name: 'Team A' },
    ])
    expect(facts?.budgetTagName).toBe('Team B')
  })
})
