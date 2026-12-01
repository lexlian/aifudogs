// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  DATA_CLASS_KEY,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  guardrailFacts,
  runChunkWaterfall,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  defaultRules,
  guardrailPlugin,
  guardrailToolCallDecision,
  isCnId,
  isUscc,
  luhn,
  redactChunk,
  redactText,
  scan,
  SlidingWindow,
} from '../src/index.ts'
import { toolCallInspector } from '@aifudogs/gateway-first-party-plugins'

/**
 * The Tier-A guardrail.
 *
 * The properties that matter are the ones the design asks for: a split pattern
 * is caught across a chunk boundary, a redaction masks the whole span, and a
 * blocked request never reaches a provider.
 */

/** The identity plugin the guardrail tests admit with. */
const identity = definePlugin({
  name: 'test.identity',
  phase: 'auth',
  apply(_ctx, hooks) {
    hooks.on('auth', (scope) => {
      scope.assign({ tenant: 'acme', principalId: 'developer', roles: ['admin'] })
    })
  },
})

/** A runtime with the supplied plugins registered. */
async function runtimeWith(plugins: Parameters<GatewayRuntime['use']>[0][]): Promise<GatewayRuntime> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  return runtime
}

/** Admit and mint a request scope. */
async function scopeFor(runtime: GatewayRuntime) {
  const outcome = await runtime.admit({
    requestId: 'req-1',
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  return (await createRequestScope(new Context(), {
    requestId: 'req-1',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })).scope
}

/** A request the runtime can run. */
function request(content: string): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content }],
    stream: true,
    metadata: new Map(),
  }
}

describe('Tier-A rules', () => {
  it('accepts only a card number that passes Luhn', () => {
    expect(luhn('4111 1111 1111 1111')).toBe(true)
    expect(luhn('4111111111111112')).toBe(false)
    expect(luhn('1234')).toBe(false)
  })

  it('finds an email and a valid card, and ignores an invalid one', () => {
    const matches = scan('mail alice@example.com card 4111 1111 1111 1111 other 4111111111111112')
    const ids = matches.map(match => match.ruleId)
    expect(ids).toContain('pii.email')
    expect(ids.filter(id => id === 'pii.credit-card')).toHaveLength(1)
  })

  it('rejects an SSN in an unissued range', () => {
    const issued = scan('ssn 123-45-6789').map(match => match.ruleId)
    const unissued = scan('ssn 000-45-6789').map(match => match.ruleId)
    expect(issued).toContain('pii.ssn')
    expect(unissued).not.toContain('pii.ssn')
  })

  it('masks the whole span and merges overlapping rules', () => {
    const text = 'key sk-abcdefghijklmnopqrstuvwxyz123456'
    const redacted = redactText(text, scan(text))
    expect(redacted).toContain('[REDACTED:')
    expect(redacted).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('ships a fresh default rule set each call', () => {
    const left = defaultRules()
    const right = defaultRules()
    expect(left).not.toBe(right)
    expect(left.map(rule => rule.id)).toEqual(right.map(rule => rule.id))
  })
})

describe('the sliding window', () => {
  it('catches a pattern split across a chunk boundary', () => {
    const window = new SlidingWindow()
    expect(window.push('contact alice@exa').matches).toEqual([])
    const second = window.push('mple.com now')
    expect(second.matches.map(match => match.ruleId)).toContain('pii.email')
  })

  it('does not report the same hit twice', () => {
    const window = new SlidingWindow()
    window.push('alice@example.com')
    const next = window.push(' and more text')
    expect(next.matches).toEqual([])
  })

  it('keeps the buffer bounded', () => {
    const window = new SlidingWindow(32)
    window.push('x'.repeat(100))
    expect(window.buffered).toBe(32)
  })

  it('redacts only the part of the chunk that overlaps the match', () => {
    const window = new SlidingWindow()
    window.push('contact alice@exa')
    const second = window.push('mple.com now')
    const redacted = redactChunk(second, 'mple.com now')
    expect(redacted).toContain('[REDACTED:pii.email]')
    expect(redacted).toContain('now')
    expect(redacted).not.toContain('mple.com')
  })
})

describe('the guardrail plugin', () => {
  it('classifies the payload in the request phase, before authorize', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('mail alice@example.com'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('confidential')

    const secretRuntime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const secrets = await scopeFor(secretRuntime)
    await secretRuntime.run(secrets, request('key AKIAIOSFODNN7EXAMPLE'), ['request'])
    expect(secrets.getData(DATA_CLASS_KEY)).toBe('restricted')
  })

  it('leaves the class unset when the guardrail is off', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'off' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('mail alice@example.com'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBeUndefined()
  })

  it('records a monitored hit and leaves the request unchanged in monitor mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const parsed = request('mail alice@example.com')
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(parsed.messages[0]!.content).toBe('mail alice@example.com')
    expect(guardrailFacts(scope)?.action).toBe('allow')
    expect(guardrailFacts(scope)?.ruleIds).toContain('pii.email')
  })

  it('rewrites the request in revise mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'revise' })])
    const scope = await scopeFor(runtime)
    const parsed = request('mail alice@example.com')
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(parsed.messages[0]!.content).toContain('[REDACTED:pii.email]')
    expect(parsed.messages[0]!.content).not.toContain('alice@example.com')
  })

  it('refuses the request before egress in block mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block' })])
    const scope = await scopeFor(runtime)
    await expect(runtime.run(scope, request('mail alice@example.com'), ['egressGuard']))
      .rejects.toBeInstanceOf(GatewayError)
  })

  it('records that a disabled control was disabled', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'off' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('mail alice@example.com'), ['egressGuard'])
    expect(guardrailFacts(scope)).toMatchObject({ mode: 'off', action: 'allow', ruleIds: [] })
  })

  it('catches a split secret across the stream and blocks it', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('hi'), ['egressGuard'])
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'token sk-live' }
      yield { type: 'text-delta', index: 0, text: 'abcdefghijklmnopqrstuvwxyz' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    await expect((async () => {
      for await (const _chunk of runChunkWaterfall(source(), inspectors, scope)) {
        // consume
      }
    })()).rejects.toThrow(/blocked by the content guardrail/)
  })

  it('rewrites a streamed hit in revise mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'revise' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('hi'), ['egressGuard'])
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'mail alice@example.com done' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    const out: StreamChunk[] = []
    for await (const chunk of runChunkWaterfall(source(), inspectors, scope)) out.push(chunk)
    const text = out.find(chunk => chunk.type === 'text-delta')
    expect(text?.type === 'text-delta' ? text.text : '').not.toContain('alice@example.com')
  })
})

/**
 * D-C06-3 / D-C06-5 / D-C06-9: the policy matrix, the reasoning channel, and
 * the streamed tool-call arguments. Each case fails on the pre-fix code.
 */
describe('the guardrail policy matrix and the other surfaces', () => {
  it('blocks only the category a tenant marks block', async () => {
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'monitor', tenants: { acme: { categories: { secret: 'block' } } } }),
    ])
    // A PII hit stays monitored: the matrix is per category and the deployment
    // default is `monitor`.
    const card = await scopeFor(runtime)
    const parsed = request('card 4111 1111 1111 1111')
    await runtime.run(card, parsed, ['egressGuard'])
    expect(guardrailFacts(card)?.action).toBe('allow')
    expect(guardrailFacts(card)?.ruleIds).toContain('pii.credit-card')

    // The same tenant's secret hit is blocked by its own override.
    const secret = await scopeFor(runtime)
    await expect(runtime.run(secret, request('key AKIAIOSFODNN7EXAMPLE'), ['egressGuard']))
      .rejects.toBeInstanceOf(GatewayError)
  })

  it('derives the policy version from the rule set', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('mail alice@example.com'), ['egressGuard'])
    expect(guardrailFacts(scope)?.policyVersion).toMatch(/^rules-v1:[0-9a-f]{12}$/)
  })

  it('records a reasoning hit without terminating under monitor', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block' })])
    const scope = await scopeFor(runtime)
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'reasoning-delta', index: 0, text: 'consider alice@example.com' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    const out: StreamChunk[] = []
    for await (const chunk of runChunkWaterfall(source(), inspectors, scope)) out.push(chunk)
    // The category mode is block, but reasoning is monitored by default, so the
    // stream survives and the hit is recorded on its own channel.
    expect(out).toHaveLength(1)
    expect(guardrailFacts(scope)?.hits.some(hit => hit.channel === 'reasoning')).toBe(true)
    expect(guardrailFacts(scope)?.action).toBe('allow')
  })

  it('revises a reasoning hit when the category mode is revise', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'revise' })])
    const scope = await scopeFor(runtime)
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'reasoning-delta', index: 0, text: 'consider alice@example.com' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    const out: StreamChunk[] = []
    for await (const chunk of runChunkWaterfall(source(), inspectors, scope)) out.push(chunk)
    const text = out.find(chunk => chunk.type === 'reasoning-delta')
    expect(text?.type === 'reasoning-delta' ? text.text : '').not.toContain('alice@example.com')
    expect(text?.type === 'reasoning-delta' ? text.text : '').toContain('[REDACTED:pii.email]')
  })

  it('terminates a reasoning hit when the reasoning policy says block', async () => {
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'block', reasoning: { mode: 'block' } }),
    ])
    const scope = await scopeFor(runtime)
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'reasoning-delta', index: 0, text: 'card 4111 1111 1111 1111' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    await expect((async () => {
      for await (const _chunk of runChunkWaterfall(source(), inspectors, scope)) {
        // consume
      }
    })()).rejects.toThrow(/blocked by the content guardrail/)
  })

  it('catches a secret split across two tool-call deltas', async () => {
    const runtime = await runtimeWith([
      identity,
      toolCallInspector({ decide: guardrailToolCallDecision({ mode: 'block' }) }),
    ])
    const scope = await scopeFor(runtime)
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'pay', argumentsDelta: '{"token":"sk-live' }
      yield { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: 'abcdefghijklmnopqrstuvwxyz"}' }
    }
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    await expect((async () => {
      for await (const _chunk of runChunkWaterfall(source(), inspectors, scope)) {
        // consume
      }
    })()).rejects.toThrow(/blocked by the content guardrail/)
    expect(guardrailFacts(scope)?.hits.some(hit => hit.channel === 'tool-call')).toBe(true)
  })
})

/**
 * D-C06-7: the CN identifiers. A syntax match is not an identifier — the GB
 * 11643 and GB 32100 check characters are what keep the rules usable.
 */
describe('the CN identifier rules', () => {
  it('accepts a resident identity number that passes the GB 11643 check', () => {
    expect(isCnId('11010519491231002X')).toBe(true)
    expect(isCnId('110105194912310021')).toBe(false)
    expect(isCnId('11010519491331002X')).toBe(false)
    expect(scan('证件 11010519491231002X').map(match => match.ruleId)).toContain('pii.cn-id-card')
  })

  it('accepts a unified social credit code that passes the GB 32100 check', () => {
    expect(isUscc('91350100M000100Y43')).toBe(true)
    expect(isUscc('91350100M000100Y44')).toBe(false)
    expect(scan('代码 91350100M000100Y43').map(match => match.ruleId)).toContain('pii.cn-uscc')
  })

  it('finds a mainland mobile number', () => {
    expect(scan('电话 13800138000').map(match => match.ruleId)).toContain('pii.cn-mobile')
  })
})
