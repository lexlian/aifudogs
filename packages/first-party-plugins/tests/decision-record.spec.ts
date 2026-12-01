// SPDX-License-Identifier: Apache-2.0
/**
 * The decision record is complete — route candidates and their selected/
 * rejected mark, the served target's pinned revision, an externally supplied
 * intent classification, a named MANUAL approver, and the writeback destination
 * all ride inside `event.metadata` and are covered by the chain hash.
 *
 * These drive the real `route` phase (a `ModelRegistry`) followed by the real
 * `audit` phase, so the candidate set is produced by the router rather than
 * hand-written into the request.
 */
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { AuditChain, compileControlMap } from '@aifudogs/gateway-audit'
import type { ControlRule } from '@aifudogs/gateway-audit'
import {
  AUDIT_RECORD_HASH_KEY,
  POLICY_DECISION_KEY,
  GatewayRuntime,
  createMemoryErrorSink,
  createRequestScope,
  setControlContext,
  setIntentClassification,
  setWriteback,
} from '@aifudogs/gateway-plugin'
import type {
  IntentClassificationFacts,
  WritebackFacts,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { auditPlugin, routePlugin } from '../src/index.ts'
import { AUDIT_CANDIDATE_LIMIT } from '../src/audit.ts'

const principal: Principal = { tenant: 'acme', principalId: 'caller', keyId: 'key-1', roles: [] }
const clock = () => new Date('2026-11-19T00:00:00Z')

/** The intent classification a caller supplies through the facts seam. */
const intent: IntentClassificationFacts = {
  classifierId: 'external.intent',
  classifierVersion: '2.1.0',
  classification: 'code_generation',
}

/** The writeback destination a caller supplies through the facts seam. */
const writeback: WritebackFacts = { destination: 'warehouse.answers' }

/**
 * A registry whose virtual model fans out to `count` targets. The first target
 * pins a revision so the model-version projection has a real value to read.
 */
function registry(count: number, pinFirst = true): ModelRegistry {
  const providers = Array.from({ length: count }, (_, index) => ({
    id: `p${index}`,
    protocol: 'openai' as const,
    baseUrl: `https://p${index}.example/v1`,
  }))
  const instance = new ModelRegistry([], { providers })
  instance.applyBundle([{
    id: 'chat',
    capabilities: ['chat'],
    targets: providers.map((provider, index) => ({
      provider: provider.id,
      model: `chat-2026-0${index}`,
      ...(pinFirst && index === 0 ? { snapshot: 'sha256:served-revision' } : {}),
    })),
  }], { providers, virtualModels: [{ id: 'v_chat', models: [{ model: 'chat' }] }] })
  return instance
}

interface RunOptions {
  readonly count?: number
  readonly pinFirst?: boolean
  readonly intent?: IntentClassificationFacts
  readonly writeback?: WritebackFacts
  readonly approver?: string
  readonly policyRule?: string
  readonly dataClass?: string
  readonly controlRules?: readonly ControlRule[]
  /** Set false to run only the audit phase over a hand-built request. */
  readonly withRoute?: boolean
}

interface RunResult {
  readonly record: AuditRecord
  readonly chain: AuditChain
  readonly request: GatewayRequest
}

/** Run the real route phase then the real audit phase and return the record. */
async function run(options: RunOptions = {}): Promise<RunResult> {
  const chain = new AuditChain({ mode: 'metadata_only', clock })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(routePlugin({ registry: registry(options.count ?? 2, options.pinFirst ?? true) }))
  runtime.use(auditPlugin({
    chain,
    ...(options.controlRules === undefined ? {} : { controlMap: compileControlMap({ version: 'test-1', rules: options.controlRules }) }),
  }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  if (options.intent !== undefined) setIntentClassification(handle.scope, options.intent)
  if (options.writeback !== undefined) setWriteback(handle.scope, options.writeback)
  if (options.approver !== undefined || options.dataClass !== undefined) {
    setControlContext(handle.scope, {
      ...(options.approver === undefined ? {} : { approver: options.approver }),
      ...(options.dataClass === undefined ? {} : { modelClass: options.dataClass }),
    })
  }
  if (options.policyRule !== undefined) {
    handle.scope.setData(POLICY_DECISION_KEY, {
      allowed: true,
      rule: options.policyRule,
      ...(options.dataClass === undefined ? {} : { dataClass: options.dataClass }),
    })
  }
  const request: GatewayRequest = {
    requestId: 'req-1',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'write a function' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
  }
  await runtime.run(handle.scope, request, options.withRoute === false ? ['audit'] : ['route', 'audit'])
  const record = chain.records()[0]
  if (record === undefined) throw new Error('the audit phase appended no record')
  return { record, chain, request }
}

const MANUAL_RULE: readonly ControlRule[] = [
  { rule: 'sample.pii', dataClass: 'restricted', clause: 'SAMPLE-A2', verdict: 'MANUAL' },
]

describe('the complete decision record', () => {
  it('projects the route candidates with a selected mark and a target', async () => {
    const { record, request } = await run()
    const candidates = record.event.metadata?.candidates as {
      model: string; provider: string; target: string; selected: boolean; reason: string
    }[]
    expect(request.candidates).toHaveLength(2)
    expect(candidates).toEqual([
      {
        model: 'chat-2026-00',
        provider: 'p0',
        target: 'p0:chat-2026-00',
        selected: true,
        reason: 'registry:v_chat',
      },
      {
        model: 'chat-2026-01',
        provider: 'p1',
        target: 'p1:chat-2026-01',
        selected: false,
        reason: 'registry:v_chat',
      },
    ])
    expect(record.event.metadata).not.toHaveProperty('candidatesTruncated')
  })

  it('caps a wide fan-out and records the truncation flag', async () => {
    const total = AUDIT_CANDIDATE_LIMIT + 3
    const { record, request } = await run({ count: total })
    expect(request.candidates).toHaveLength(total)
    const candidates = record.event.metadata?.candidates as { selected: boolean }[]
    expect(candidates).toHaveLength(AUDIT_CANDIDATE_LIMIT)
    expect(candidates.filter(candidate => candidate.selected).map(candidate => candidate.selected)).toEqual([true])
    expect(record.event.metadata?.candidatesTruncated).toBe(true)
  })

  it('records the served target pinned revision, and omits it when absent', async () => {
    const pinned = await run()
    expect(pinned.record.event.metadata?.modelVersion).toBe('sha256:served-revision')

    const unpinned = await run({ pinFirst: false })
    expect(unpinned.record.event.metadata).not.toHaveProperty('modelVersion')
  })

  it('records an external intent classification only when supplied', async () => {
    const withIntent = await run({ intent })
    expect(withIntent.record.event.metadata?.intent).toEqual(intent)

    const without = await run()
    expect(without.record.event.metadata).not.toHaveProperty('intent')
  })

  it('records a named approver on MANUAL and fails closed to BLOCKED without one', async () => {
    const withApprover = await run({
      policyRule: 'sample.pii',
      dataClass: 'restricted',
      approver: 'alice@example.com',
      controlRules: MANUAL_RULE,
    })
    expect(withApprover.record.event.control).toMatchObject({
      verdict: 'MANUAL',
      approver: 'alice@example.com',
    })

    const without = await run({
      policyRule: 'sample.pii',
      dataClass: 'restricted',
      controlRules: MANUAL_RULE,
    })
    expect(without.record.event.control).toMatchObject({
      verdict: 'BLOCKED',
      reason: 'manual-approver-missing',
    })
    expect(without.record.event.control).not.toHaveProperty('approver')
    expect(without.chain.verify().valid).toBe(true)
  })

  it('records the writeback destination only when supplied', async () => {
    const withWriteback = await run({ writeback })
    expect(withWriteback.record.event.metadata?.writeback).toEqual(writeback)

    const without = await run()
    expect(without.record.event.metadata).not.toHaveProperty('writeback')
  })

  it('keeps the chain hash covering every new metadata field', async () => {
    const first = await run({ intent })
    const second = await run({ intent: { ...intent, classification: 'summarisation' } })
    // Same route, same clock, same seq — the only difference is the intent
    // metadata, so a different record hash proves the chain covers it.
    expect(first.record.event.metadata?.intent).not.toEqual(second.record.event.metadata?.intent)
    expect(first.record.hash).not.toBe(second.record.hash)
    expect(first.chain.verify().valid).toBe(true)
    expect(second.chain.verify().valid).toBe(true)
    expect(first.record.hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('adds no new metadata field when no new fact exists', async () => {
    // A hand-built routed request with no candidates, no pinned revision and
    // no scope facts stays byte-for-byte identical to the earlier shape.
    const { record } = await run({ withRoute: false })
    const metadata = record.event.metadata as Record<string, unknown>
    for (const key of ['candidates', 'candidatesTruncated', 'modelVersion', 'intent', 'writeback']) {
      expect(metadata).not.toHaveProperty(key)
    }
  })

  it('publishes the chained hash to the request scope for the span join', async () => {
    const chain = new AuditChain({ mode: 'metadata_only', clock })
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    const request: GatewayRequest = {
      requestId: 'req-1',
      model: 'v_chat',
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      metadata: new Map(),
      action: 'chat:complete',
      route: { model: 'chat-2026-00', provider: 'p0' },
    }
    await runtime.run(handle.scope, request, ['audit'])
    expect(handle.scope.getData(AUDIT_RECORD_HASH_KEY)).toBe(chain.records()[0]?.hash)
  })
})
