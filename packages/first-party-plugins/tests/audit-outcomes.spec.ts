// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
  setGuardrailFacts,
  setRequestOutcome,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { AuditChain } from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { auditPlugin } from '../src/index.ts'

/**
 * The audit producer's record shapes that the main suite does not reach.
 *
 * A record must be complete enough to answer "who, what, which control" without
 * a join: the actor falls back through the credential chain, the outcome is
 * decided from the settled facts rather than from the presence of a usage
 * block, and a truncated input says so.
 */

const principal: Principal = { tenant: 'acme', principalId: 'user-1', keyId: 'key-1', roles: [] }

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'the prompt' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route: { model: 'mock-chat', provider: 'mock' },
    usage: { inputTokens: 3, outputTokens: 6 },
    ...overrides,
  }
}

interface AuditOptions {
  mode?: 'metadata_only' | 'full_payload'
  inputLimit?: number
  principal?: Principal
  before?: (scope: Awaited<ReturnType<typeof createRequestScope>>['scope']) => void
}

/** Run the audit phase once and return the record it appended. */
async function audit(parsed: GatewayRequest, options: AuditOptions = {}): Promise<AuditRecord> {
  const chain = new AuditChain({ mode: options.mode, clock: () => new Date('2026-11-11T00:00:00Z') })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain, ...(options.inputLimit !== undefined ? { inputLimit: options.inputLimit } : {}) }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-1',
    tenant: 'acme',
    principal: options.principal ?? principal,
  })
  options.before?.(handle.scope)
  await runtime.run(handle.scope, parsed, ['audit'])
  const record = chain.records()[0]
  if (record === undefined) throw new Error('the audit phase appended no record')
  return record
}

describe('the audit record on the cases the main suite does not reach', () => {
  it('truncates the retained input at the configured cap and says so', async () => {
    const record = await audit(request(), { mode: 'full_payload', inputLimit: 5 })
    expect(record.event.input).toBe('user:')
    expect(record.event.metadata?.inputTruncated).toBe(true)
    // The full input is the one that was cut, not a shorter one.
    expect(record.event.input?.length).toBe(5)
  })

  it('leaves a short input whole and unmarked', async () => {
    const record = await audit(request(), { mode: 'full_payload', inputLimit: 1_000 })
    expect(record.event.input).toBe('user: the prompt')
    expect(record.event.metadata).not.toHaveProperty('inputTruncated')
  })

  it('records deny for a guardrail outcome even when no guardrail fact blocked', async () => {
    const record = await audit(request(), {
      before: scope => setRequestOutcome(scope, 'guardrail'),
    })
    expect(record.event.outcome).toBe('deny')
    expect(record.event.metadata).not.toHaveProperty('guardrail')
  })

  it('attributes the actor to the key, then to the tenant, when no principal id exists', async () => {
    const byKey = await audit(request(), { principal: { tenant: 'acme', keyId: 'key-1', roles: [] } })
    expect(byKey.event.actor).toBe('key-1')
    const byTenant = await audit(request(), { principal: { tenant: 'acme', roles: [] } })
    expect(byTenant.event.actor).toBe('acme')
  })

  it('records the credential id even when the actor is a principal id', async () => {
    // The console's egress search filters by API key; the actor alone is the
    // principal id when the key carries one, so the key id needs its own field.
    const record = await audit(request())
    expect(record.event.actor).toBe('user-1')
    expect(record.event.metadata?.keyId).toBe('key-1')
    const withoutKey = await audit(request(), { principal: { tenant: 'acme', roles: [] } })
    expect(withoutKey.event.metadata).not.toHaveProperty('keyId')
  })

  it('records the route region and a degraded guardrail', async () => {
    const record = await audit(
      request({ route: { model: 'mock-chat', provider: 'mock', region: 'eu-west-1' } }),
      {
        before: scope => setGuardrailFacts(scope, {
          mode: 'revise',
          action: 'revise',
          surface: 'egressGuard',
          layer: 1,
          ruleIds: [],
          hits: [],
          redactions: 2,
          policyVersion: 'rules-v1:test',
          degraded: true,
        }),
      },
    )
    expect(record.event.metadata).toMatchObject({ region: 'eu-west-1' })
    expect(record.event.metadata?.guardrail).toMatchObject({ terminated: false, degraded: true, redactions: 2 })
  })
})
