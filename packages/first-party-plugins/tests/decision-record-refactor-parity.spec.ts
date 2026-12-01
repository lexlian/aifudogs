// SPDX-License-Identifier: Apache-2.0
/**
 * The audit producer consumes the shared projections.
 *
 * The audit record is canonical JSON, so every assertion here is on the exact
 * serialized bytes of a fixture record. A field added to a route/cache/billing
 * projection — or a policy fact read twice and normalized differently — changes
 * those bytes and fails here.
 */
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { AuditChain, canonicalJson, compileControlMap } from '@aifudogs/gateway-audit'
import type { AuditRecord, ControlRule } from '@aifudogs/gateway-audit'
import {
  BILLING_FACTS_KEY,
  CACHE_DECISION_KEY,
  POLICY_DECISION_KEY,
  GatewayRuntime,
  billingPriceOf,
  cacheDecisionRecord,
  createMemoryErrorSink,
  createRequestScope,
  routeDecisionRecord,
} from '@aifudogs/gateway-plugin'
import type { BillingFact, CacheDecisionFacts, PolicyDecisionRecord } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { auditPlugin } from '../src/index.ts'

const principal: Principal = { tenant: 'acme', principalId: 'u-1', keyId: 'k-1', roles: [] }
const clock = () => new Date('2026-11-19T00:00:00Z')

const route = {
  model: 'upstream-7',
  provider: 'provider-7',
  reason: 'registry:fast-chat',
  upstream: 'https://provider-7.example/v1',
  region: 'eu-west',
}

const priced: BillingFact = {
  costMicros: 2_500_000,
  rateCardVersion: 'card-7',
  skuId: 'provider-7:upstream-7:text',
  currency: 'USD',
}

interface RunOptions {
  readonly route?: typeof route
  readonly policy?: PolicyDecisionRecord
  readonly billing?: BillingFact
  readonly cache?: CacheDecisionFacts
  readonly controlRules?: readonly ControlRule[]
}

async function run(options: RunOptions = {}): Promise<AuditRecord> {
  const chain = new AuditChain({ mode: 'metadata_only', clock })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({
    chain,
    ...(options.controlRules === undefined
      ? {}
      : { controlMap: compileControlMap({ version: 'parity-1', rules: options.controlRules }) }),
  }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-parity', tenant: 'acme', principal })
  if (options.policy !== undefined) handle.scope.setData(POLICY_DECISION_KEY, options.policy)
  if (options.billing !== undefined) handle.scope.setData(BILLING_FACTS_KEY, options.billing)
  if (options.cache !== undefined) handle.scope.setData(CACHE_DECISION_KEY, options.cache)
  const request: GatewayRequest = {
    requestId: 'req-parity',
    model: 'fast-chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    ...(options.route === undefined ? {} : { route: options.route }),
  }
  await runtime.run(handle.scope, request, ['audit'])
  await handle.dispose()
  const record = chain.records()[0]
  if (record === undefined) throw new Error('the audit phase appended no record')
  return record
}

describe('the audit embeds the full route projection', () => {
  it('writes exactly the projected route keys, byte for byte', async () => {
    const metadata = (await run({ route })).event.metadata as Record<string, unknown>
    const projected = routeDecisionRecord({ route }) as Record<string, unknown>
    const picked: Record<string, unknown> = {}
    for (const key of Object.keys(projected)) picked[key] = metadata[key]
    expect(canonicalJson(picked)).toBe(canonicalJson(projected))
    expect(Object.keys(picked).sort()).toEqual([
      'provider', 'region', 'routeReason', 'servedModel', 'upstream', 'upstreamModel',
    ])
    // No route field leaks in that is not in the projection.
    expect(metadata).not.toHaveProperty('gatewayModel')
    expect(metadata).not.toHaveProperty('targetId')
  })

  it('the servedModel and upstreamModel aliases agree', async () => {
    const metadata = (await run({ route })).event.metadata as Record<string, unknown>
    expect(metadata.servedModel).toBe(route.model)
    expect(metadata.upstreamModel).toBe(route.model)
    expect(metadata.servedModel).toBe(metadata.upstreamModel)
  })

  it('adds no route key when no route resolved', async () => {
    const metadata = (await run()).event.metadata as Record<string, unknown>
    for (const key of Object.keys(routeDecisionRecord({ route }))) {
      expect(metadata).not.toHaveProperty(key)
    }
  })
})

describe('the audit bool is the declared cache view', () => {
  const cases: readonly {
    readonly mode: CacheDecisionFacts['mode']
    readonly expected: boolean | undefined
  }[] = [
    { mode: 'hit', expected: true },
    { mode: 'miss', expected: false },
    { mode: 'bypass', expected: false },
  ]

  for (const testCase of cases) {
    it(`${testCase.mode} writes cacheHit = ${String(testCase.expected)}`, async () => {
      const cache: CacheDecisionFacts = { key: 'cache-key', mode: testCase.mode, namespace: 'ns' }
      const metadata = (await run({ cache })).event.metadata as Record<string, unknown>
      const expected = cacheDecisionRecord({ mode: cache.mode, servedL1: cache.mode === 'hit' }).hit
      expect(expected).toBe(testCase.expected)
      expect(metadata.cacheHit).toBe(expected)
      expect(canonicalJson({ cacheHit: metadata.cacheHit })).toBe(canonicalJson({ cacheHit: testCase.expected }))
    })
  }

  it('omits cacheHit when no L1 decision ran', async () => {
    const metadata = (await run()).event.metadata as Record<string, unknown>
    expect(metadata).not.toHaveProperty('cacheHit')
  })
})

describe('the audit consumes named fields from the billing projection', () => {
  it('writes costMicros and rateCardVersion from the projection, byte for byte', async () => {
    const metadata = (await run({ billing: priced })).event.metadata as Record<string, unknown>
    const price = billingPriceOf(priced)
    expect(canonicalJson({
      costMicros: metadata.costMicros,
      rateCardVersion: metadata.rateCardVersion,
    })).toBe(canonicalJson({
      costMicros: price.costMicros,
      rateCardVersion: price.rateCardVersion,
    }))
    expect(metadata).not.toHaveProperty('unpricedReason')
  })

  it('writes unpricedReason and no amount from an unpriced fact', async () => {
    const unpriced: BillingFact = {
      skuId: 'provider-7:upstream-7:text',
      currency: 'USD',
      unpricedReason: 'no rate card prices the served model',
    }
    const metadata = (await run({ billing: unpriced })).event.metadata as Record<string, unknown>
    expect(metadata.unpricedReason).toBe(unpriced.unpricedReason)
    expect(metadata).not.toHaveProperty('costMicros')
    expect(metadata).not.toHaveProperty('rateCardVersion')
  })
})

describe('one policy-fact read feeds both consumers', () => {
  const controlRules: readonly ControlRule[] = [
    { rule: 'policy-rule-1', dataClass: 'restricted', clause: 'CL-7', verdict: 'VALID' },
  ]

  it('the metadata and the clause binding name the same rule and data class', async () => {
    const record = await run({
      policy: { allowed: true, reason: 'permitted', rule: 'policy-rule-1', dataClass: 'restricted' },
      controlRules,
    })
    const metadata = record.event.metadata as Record<string, unknown>
    expect(metadata.dataClass).toBe('restricted')
    expect(metadata.policyRule).toBe('policy-rule-1')
    expect(metadata.policyReason).toBe('permitted')
    expect(record.event.control).toMatchObject({ rule: 'policy-rule-1', dataClass: 'restricted' })
  })

  const fixture = {
    route,
    policy: { allowed: true, reason: 'permitted', rule: 'policy-rule-1', dataClass: 'restricted' },
    billing: priced,
    cache: { key: 'cache-key', mode: 'hit', namespace: 'ns' },
    controlRules,
  } as const

  it('pins the whole fixture event byte for byte', async () => {
    const record = await run(fixture)
    expect(canonicalJson(record.event)).toBe(GOLDEN_POLICY_EVENT)
  })

  it('matches the pre-refactor hand projection byte for byte', async () => {
    const metadata = (await run(fixture)).event.metadata as Record<string, unknown>
    // The old producer projected each of these fields by hand. Reconstructing
    // that projection here and comparing canonical bytes proves the move did
    // not add, drop or rename a metadata key (nor change a value).
    const { route: r, policy: p, billing: b } = fixture
    const handProjected = {
      ...(r.model !== undefined ? { servedModel: r.model } : {}),
      ...(r.model !== undefined ? { upstreamModel: r.model } : {}),
      ...(r.reason !== undefined ? { routeReason: r.reason } : {}),
      ...(r.provider !== undefined ? { provider: r.provider } : {}),
      ...(r.upstream !== undefined ? { upstream: r.upstream } : {}),
      ...(r.region !== undefined ? { region: r.region } : {}),
      ...(p.dataClass !== undefined ? { dataClass: p.dataClass } : {}),
      ...(p.reason !== undefined ? { policyReason: p.reason } : {}),
      ...(p.rule !== undefined ? { policyRule: p.rule } : {}),
      cacheHit: true,
      ...(b.costMicros === undefined ? {} : { costMicros: b.costMicros }),
      ...(b.rateCardVersion === undefined ? {} : { rateCardVersion: b.rateCardVersion }),
      ...(b.unpricedReason === undefined ? {} : { unpricedReason: b.unpricedReason }),
    }
    const picked: Record<string, unknown> = {}
    for (const key of Object.keys(handProjected)) picked[key] = metadata[key]
    expect(canonicalJson(picked)).toBe(canonicalJson(handProjected))
    // The only other metadata keys are the untouched identity/model facts.
    expect(Object.keys(metadata).sort()).toEqual([
      ...Object.keys(handProjected).sort(),
      'keyId',
      'model',
    ].sort())
  })
})

/** Captured from the fixture above; a byte change is a behaviour change. */
const GOLDEN_POLICY_EVENT = '{"action":"chat:complete","actor":"u-1","control":{"clause":"CL-7","controlMapHash":"890992eead95fc133a7a0b1b0bd8d20059c640eb3ee2707c554506cd746b50ef","dataClass":"restricted","rule":"policy-rule-1","verdict":"VALID","version":"parity-1"},"inputHash":"c0fbd2efb094bcb4c1df3f247a1f1ab837b1e081a0d924492fc0fe0f57f329af","metadata":{"cacheHit":true,"costMicros":2500000,"dataClass":"restricted","keyId":"k-1","model":"fast-chat","policyReason":"permitted","policyRule":"policy-rule-1","provider":"provider-7","rateCardVersion":"card-7","region":"eu-west","routeReason":"registry:fast-chat","servedModel":"upstream-7","upstream":"https://provider-7.example/v1","upstreamModel":"upstream-7"},"orgId":"acme","outcome":"allow","requestId":"req-parity","target":"fast-chat","type":"inference.request"}'
