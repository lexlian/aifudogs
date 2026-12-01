// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
  setAuditResponse,
  setGuardrailFacts,
  setPhaseOutcomes,
  setRequestOutcome,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { AuditChain } from '@aifudogs/gateway-audit'
import { auditPlugin } from '../src/index.ts'

/**
 * The audit producer.
 *
 * The audit package owns the chain; this plugin is the shipped gateway's
 * producer. The mode shapes the record: metadata-only keeps the hashes and
 * drops the text, full-payload keeps both, and the response digest is recorded
 * either way so the two modes join by hash.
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

/** Run the audit phase once and return the chain. */
async function audit(
  parsed: GatewayRequest,
  options: { mode?: 'metadata_only' | 'full_payload'; capture?: string; principal?: Principal } = {},
) {
  const chain = new AuditChain({ mode: options.mode, clock: () => new Date('2026-11-11T00:00:00Z') })
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(auditPlugin({ chain }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-1',
    tenant: 'acme',
    principal: options.principal ?? principal,
  })
  if (options.capture !== undefined) {
    setAuditResponse(handle.scope, { hash: 'a'.repeat(64), chars: options.capture.length, truncated: false, text: options.capture })
  }
  await runtime.run(handle.scope, parsed, ['audit'])
  return chain
}

describe('the audit producer', () => {
  it('appends one verifiable record per request', async () => {
    const chain = await audit(request(), { capture: 'the answer' })
    expect(chain.records()).toHaveLength(1)
    const record = chain.records()[0]!
    expect(record.event).toMatchObject({
      type: 'inference.request',
      actor: 'user-1',
      action: 'chat:complete',
      target: 'mock-chat',
      requestId: 'req-1',
      orgId: 'acme',
      outcome: 'allow',
    })
    expect(record.event.metadata).toMatchObject({
      model: 'mock-chat',
      provider: 'mock',
      responseHash: 'a'.repeat(64),
    })
    expect(chain.verify().valid).toBe(true)
  })

  it('records only the principal data region in metadata when present', async () => {
    const chain = await audit(request(), {
      principal: { ...principal, dataRegion: 'eu-west-1' },
    })
    const event = chain.records()[0]!.event
    expect(event.metadata).toEqual({
      model: 'mock-chat',
      servedModel: 'mock-chat',
      upstreamModel: 'mock-chat',
      provider: 'mock',
      keyId: 'key-1',
      dataRegion: 'eu-west-1',
      usage: { inputTokens: 3, outputTokens: 6 },
    })
  })

  it('leaves metadata unchanged when the principal has no data region', async () => {
    const chain = await audit(request())
    const event = chain.records()[0]!.event
    expect(event.metadata).toEqual({
      model: 'mock-chat',
      servedModel: 'mock-chat',
      upstreamModel: 'mock-chat',
      provider: 'mock',
      keyId: 'key-1',
      usage: { inputTokens: 3, outputTokens: 6 },
    })
    expect(event.metadata).not.toHaveProperty('dataRegion')
  })

  it('records the opening-phase decision path when the HTTP layer set it', async () => {
    const chain = new AuditChain({ clock: () => new Date('2026-11-11T00:00:00Z') })
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    // The HTTP layer sets this before the closing phases run; the audit
    // producer states the request's decision path.
    setPhaseOutcomes(handle.scope, {
      phases: [
        { phase: 'authorize', outcome: 'ok' },
        { phase: 'egressGuard', outcome: 'ok' },
        { phase: 'budget', outcome: 'ok' },
        { phase: 'route', outcome: 'fail-closed' },
      ],
    })
    await runtime.run(handle.scope, request(), ['audit'])
    const event = chain.records()[0]!.event
    expect(event.metadata?.phaseOutcomes).toEqual([
      { phase: 'authorize', outcome: 'ok' },
      { phase: 'egressGuard', outcome: 'ok' },
      { phase: 'budget', outcome: 'ok' },
      { phase: 'route', outcome: 'fail-closed' },
    ])
  })

  it('omits phaseOutcomes when the HTTP layer did not record them', async () => {
    const chain = await audit(request())
    const event = chain.records()[0]!.event
    expect(event.metadata).not.toHaveProperty('phaseOutcomes')
  })

  it('drops the text but keeps the hashes in metadata_only', async () => {
    const chain = await audit(request(), { capture: 'the answer' })
    const event = chain.records()[0]!.event
    expect(event.input).toBeUndefined()
    expect(event.output).toBeUndefined()
    expect(event.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(event.metadata?.responseHash).toBe('a'.repeat(64))
  })

  it('keeps the text in full_payload', async () => {
    const chain = await audit(request(), { mode: 'full_payload', capture: 'the answer' })
    const record = chain.records()[0]!
    expect(record.mode).toBe('full_payload')
    expect(record.event.input).toBe('user: the prompt')
    expect(record.event.output).toBe('the answer')
    expect(record.event.inputHash).toMatch(/^[0-9a-f]{64}$/)
    expect(chain.verify().valid).toBe(true)
  })

  it('records allow for a clean response that reported no usage block', async () => {
    // D-C06-6: an absent usage block is not a failure. Inferring the outcome
    // from it made a served request look like an error.
    const chain = await audit(request({ usage: undefined }))
    expect(chain.records()[0]!.event.outcome).toBe('allow')
  })

  it('records deny and the fired rules when the guardrail terminated the request', async () => {
    const chain = new AuditChain({ clock: () => new Date('2026-11-11T00:00:00Z') })
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    setGuardrailFacts(handle.scope, {
      mode: 'block',
      action: 'block',
      surface: 'egressGuard',
      layer: 1,
      ruleIds: ['pii.credit-card'],
      hits: [{
        ruleId: 'pii.credit-card',
        category: 'pii',
        surface: 'egressGuard',
        layer: 1,
        matches: 1,
        channel: 'text',
      }],
      redactions: 0,
      policyVersion: 'rules-v1:test',
    })
    setRequestOutcome(handle.scope, 'guardrail')
    await runtime.run(handle.scope, request(), ['audit'])
    const event = chain.records()[0]!.event
    expect(event.outcome).toBe('deny')
    expect(event.metadata?.guardrail).toMatchObject({
      mode: 'block',
      action: 'block',
      terminated: true,
      ruleIds: ['pii.credit-card'],
      policyVersion: 'rules-v1:test',
    })
  })

  it('records an error outcome when the request ended in error', async () => {
    const chain = new AuditChain({ clock: () => new Date('2026-11-11T00:00:00Z') })
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    setRequestOutcome(handle.scope, 'error')
    await runtime.run(handle.scope, request({ usage: undefined }), ['audit'])
    expect(chain.records()[0]!.event.outcome).toBe('error')
  })

  it('a failed audit does not fail the request', async () => {
    const chain = new AuditChain()
    let appended = 0
    chain.append = () => {
      appended++
      throw new Error('the chain is broken')
    }
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
    await runtime.run(handle.scope, request(), ['audit'])
    expect(appended).toBe(1)
    expect(handle.scope.degradations.some(entry => entry.plugin === 'audit.chain')).toBe(true)
  })
})
