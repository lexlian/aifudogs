// SPDX-License-Identifier: Apache-2.0
/**
 * The guardrail's failure and boundary paths.
 *
 * `guardrail.spec.ts` proves the policy matrix on a healthy detector. This file
 * proves the two halves the design calls out and a happy-path test cannot see:
 * a **detector fault** becomes a visible `degraded` decision and refuses only in
 * `block` mode (D-C06-2), and the surfaces that are easy to forget — the
 * tool-call arguments, the reasoning channel, and the merge of two decisions
 * into one record — carry their hits into the audit record.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  DATA_CLASS_KEY,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  guardrailFacts,
  setGuardrailFacts,
} from '@aifudogs/gateway-plugin'
import type { GuardrailFacts } from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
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
import type { GuardrailMatch, GuardrailObservation, GuardrailRule } from '../src/index.ts'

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

/** A rule whose predicate faults, standing in for a broken detector. */
const faultyRule: GuardrailRule = {
  id: 'pii.faulty',
  category: 'pii',
  description: 'A detector that cannot be evaluated.',
  pattern: /x/g,
  accepts: () => {
    throw new Error('detector fault')
  },
}

/** The guardrail's contributed chunk inspector. */
function chunkInspector(runtime: GatewayRuntime) {
  const [entry] = runtime.chunkInspectors()
  return entry!.inspector
}

/** The error a rejected run produced, or `undefined` when it resolved. */
async function failureOf(run: Promise<unknown>): Promise<GatewayError | undefined> {
  try {
    await run
    return undefined
  } catch (error) {
    return error as GatewayError
  }
}

describe('the guardrail request surface boundaries', () => {
  it('classifies a tool-call argument in the request phase', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const withCall: GatewayRequest = {
      ...request('please pay'),
      messages: [{
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'pay', arguments: '{"key":"AKIAIOSFODNN7EXAMPLE"}' }],
      }],
    }
    await runtime.run(scope, withCall, ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('restricted')
  })

  it('leaves the class unset when a detector faults in the request phase', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor', rules: [faultyRule] })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('fault x'), ['request'])
    // A class that was never computed must not read as `public`: a rule that
    // requires a class has to deny, not admit unchecked data.
    expect(scope.getData(DATA_CLASS_KEY)).toBeUndefined()
  })

  it('classifies a clean payload as public', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('a perfectly ordinary sentence'), ['request'])
    expect(scope.getData(DATA_CLASS_KEY)).toBe('public')
  })
})

describe('the guardrail egress surface boundaries', () => {
  it('inspects tool-call arguments and leaves them untouched in monitor mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const parsed: GatewayRequest = {
      ...request('hello'),
      messages: [{
        role: 'assistant',
        content: 'hello',
        toolCalls: [{ id: 'call_1', name: 'mail', arguments: '{"to":"alice@example.com"}' }],
      }],
    }
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(guardrailFacts(scope)?.hits).toMatchObject([
      { ruleId: 'pii.email', channel: 'tool-call', matches: 1 },
    ])
    expect(parsed.messages[0]!.toolCalls![0]!.arguments).toBe('{"to":"alice@example.com"}')
  })

  it('redacts a tool-call argument in revise mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'revise' })])
    const scope = await scopeFor(runtime)
    const parsed: GatewayRequest = {
      ...request('hello'),
      messages: [{
        role: 'assistant',
        content: 'hello',
        toolCalls: [{ id: 'call_1', name: 'mail', arguments: '{"to":"alice@example.com"}' }],
      }],
    }
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(parsed.messages[0]!.content).toBe('hello')
    expect(parsed.messages[0]!.toolCalls![0]!.arguments).toContain('[REDACTED:pii.email]')
    expect(parsed.messages[0]!.toolCalls![0]!.arguments).not.toContain('alice@example.com')
    expect(guardrailFacts(scope)?.redactions).toBe(1)
  })

  it('redacts the content and the tool-call arguments in the same message', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'revise' })])
    const scope = await scopeFor(runtime)
    const parsed: GatewayRequest = {
      ...request('mail alice@example.com'),
      messages: [{
        role: 'assistant',
        content: 'mail alice@example.com',
        toolCalls: [{ id: 'call_1', name: 'mail', arguments: '{"to":"bob@example.com"}' }],
      }],
    }
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(parsed.messages[0]!.content).not.toContain('alice@example.com')
    expect(parsed.messages[0]!.toolCalls![0]!.arguments).not.toContain('bob@example.com')
    expect(guardrailFacts(scope)?.redactions).toBe(2)
  })

  it('records a degraded scan as the action even when another message still fired', async () => {
    const decisions: GuardrailObservation[] = []
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({
        mode: 'monitor',
        rules: [faultyRule, ...defaultRules()],
        onDecision: decision => decisions.push(decision),
      }),
    ])
    const scope = await scopeFor(runtime)
    const parsed: GatewayRequest = {
      ...request('fault x'),
      messages: [
        { role: 'user', content: 'fault x' },
        { role: 'user', content: 'mail bob@mail.test' },
      ],
    }
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(guardrailFacts(scope)?.degraded).toBe(true)
    expect(guardrailFacts(scope)?.ruleIds).toContain('pii.email')
    expect(decisions).toContainEqual(expect.objectContaining({
      rule: 'pii.email',
      action: 'degraded',
      surface: 'egressGuard',
    }))
  })

  it('falls back to monitor when a tenant policy names no mode or category', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ tenants: { acme: {} } })])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('mail alice@example.com'), ['egressGuard'])
    expect(guardrailFacts(scope)).toMatchObject({ mode: 'monitor', action: 'allow' })
  })

  it('records a degraded egress scan and continues under monitor', async () => {
    const decisions: GuardrailObservation[] = []
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'monitor', rules: [faultyRule], onDecision: decision => decisions.push(decision) }),
    ])
    const scope = await scopeFor(runtime)
    await runtime.run(scope, request('fault x'), ['egressGuard'])
    expect(guardrailFacts(scope)).toMatchObject({ mode: 'monitor', action: 'allow', degraded: true })
    expect(decisions).toContainEqual(expect.objectContaining({
      rule: 'layer-1',
      action: 'degraded',
      surface: 'egressGuard',
    }))
  })

  it('refuses a degraded egress scan in block mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block', rules: [faultyRule] })])
    const scope = await scopeFor(runtime)
    const error = await failureOf(runtime.run(scope, request('fault x'), ['egressGuard']))
    expect(error).toBeInstanceOf(GatewayError)
    expect(error?.status).toBe(403)
    expect(error?.details).toMatchObject({ guardrail: true, ruleIds: [], degraded: true })
  })

  it('turns an unexpected egress fault into a degraded decision under monitor', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const malformed = {
      ...request('hi'),
      messages: [{ role: 'user', content: 'hi', toolCalls: 'not-an-array' }],
    } as unknown as GatewayRequest
    await runtime.run(scope, malformed, ['egressGuard'])
    expect(guardrailFacts(scope)).toMatchObject({ action: 'allow', degraded: true })
  })

  it('refuses an unexpected egress fault in block mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block' })])
    const scope = await scopeFor(runtime)
    const malformed = {
      ...request('hi'),
      messages: [{ role: 'user', content: 'hi', toolCalls: 'not-an-array' }],
    } as unknown as GatewayRequest
    const error = await failureOf(runtime.run(scope, malformed, ['egressGuard']))
    expect(error).toBeInstanceOf(GatewayError)
    expect(error?.message).toContain('could not evaluate the request')
    expect(error?.details).toMatchObject({ guardrail: true, degraded: true })
  })
})

describe('the guardrail stream surface boundaries', () => {
  it('does not inspect reasoning when its channel is off', async () => {
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'monitor', reasoning: { mode: 'off' } }),
    ])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    const verdict = await inspector.inspect(
      { type: 'reasoning-delta', index: 0, text: 'consider alice@example.com' },
      scope,
    )
    expect(verdict).toEqual({ action: 'pass' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })

  it('passes a usage or finish chunk through without inspecting it', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    expect(await inspector.inspect({
      type: 'usage',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }, scope)).toEqual({ action: 'pass' })
    expect(await inspector.inspect({ type: 'finish', reason: 'stop' }, scope)).toEqual({ action: 'pass' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })

  it('passes a text chunk without inspecting it when the policy is off', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'off' })])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    expect(await inspector.inspect({ type: 'text-delta', index: 0, text: 'mail alice@example.com' }, scope))
      .toEqual({ action: 'pass' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })

  it('records a detector fault as a degraded stream decision', async () => {
    const decisions: GuardrailObservation[] = []
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'monitor', rules: [faultyRule], onDecision: decision => decisions.push(decision) }),
    ])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    const verdict = await inspector.inspect({ type: 'text-delta', index: 0, text: 'fault x' }, scope)
    expect(verdict).toEqual({ action: 'pass' })
    expect(guardrailFacts(scope)).toMatchObject({ surface: 'streamChunk', action: 'allow', degraded: true })
    expect(decisions).toContainEqual(expect.objectContaining({
      rule: 'layer-1',
      action: 'degraded',
      surface: 'streamChunk',
    }))
  })

  it('blocks the stream when a detector faults in block mode', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block', rules: [faultyRule] })])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    const verdict = await inspector.inspect({ type: 'text-delta', index: 0, text: 'fault x' }, scope)
    expect(verdict.action).toBe('block')
    expect(verdict.action === 'block' ? verdict.reason : '').toContain('could not evaluate the response')
    expect(guardrailFacts(scope)?.degraded).toBe(true)
  })
})

describe('the guardrail tool-call decision boundaries', () => {
  it('allows without scanning when every category is off', async () => {
    const runtime = await runtimeWith([identity])
    const scope = await scopeFor(runtime)
    const decide = guardrailToolCallDecision({ mode: 'off' })
    expect(decide({ arguments: '{"key":"AKIAIOSFODNN7EXAMPLE"}' }, scope)).toEqual({ action: 'allow' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })

  it('allows a monitored match but records it on the tool-call channel', async () => {
    const runtime = await runtimeWith([identity])
    const scope = await scopeFor(runtime)
    const decide = guardrailToolCallDecision({ mode: 'monitor' })
    expect(decide({ arguments: '{"to":"alice@example.com"}' }, scope)).toEqual({ action: 'allow' })
    expect(guardrailFacts(scope)?.hits).toMatchObject([
      { ruleId: 'pii.email', channel: 'tool-call', matches: 1 },
    ])
  })

  it('allows a clean tool call without recording a decision', async () => {
    const runtime = await runtimeWith([identity])
    const scope = await scopeFor(runtime)
    const decide = guardrailToolCallDecision({ mode: 'monitor' })
    expect(decide({ arguments: '{"ok":true}' }, scope)).toEqual({ action: 'allow' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })

  it('refuses a faulting detector in block mode', async () => {
    const runtime = await runtimeWith([identity])
    const scope = await scopeFor(runtime)
    const decide = guardrailToolCallDecision({ mode: 'block', rules: [faultyRule] })
    const verdict = decide({ arguments: 'x' }, scope)
    expect(verdict.action).toBe('block')
    expect(verdict.action === 'block' ? verdict.reason : '').toContain('could not evaluate the tool call')
  })

  it('allows a faulting detector outside block mode', async () => {
    const runtime = await runtimeWith([identity])
    const scope = await scopeFor(runtime)
    const decide = guardrailToolCallDecision({ mode: 'monitor', rules: [faultyRule] })
    expect(decide({ arguments: 'x' }, scope)).toEqual({ action: 'allow' })
    expect(guardrailFacts(scope)).toBeUndefined()
  })
})

describe('the guardrail decision record', () => {
  it('counts repeated hits of one rule into a single hit', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    const inspector = chunkInspector(runtime)
    await inspector.inspect({ type: 'text-delta', index: 0, text: 'a@b.co and c@d.co' }, scope)
    expect(guardrailFacts(scope)?.hits).toMatchObject([{ ruleId: 'pii.email', matches: 2 }])
  })

  it('merges a streamed hit into facts an earlier surface recorded', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'block' })])
    const scope = await scopeFor(runtime)
    const seed: GuardrailFacts = {
      mode: 'monitor',
      action: 'allow',
      surface: 'streamChunk',
      layer: 1,
      ruleIds: ['pii.email'],
      // An earlier surface recorded the hit without a channel; the merge must
      // key it as the text channel rather than dropping it.
      hits: [{ ruleId: 'pii.email', category: 'pii', surface: 'streamChunk', layer: 1, matches: 1 }],
      redactions: 0,
      policyVersion: 'seed',
    }
    setGuardrailFacts(scope, seed)

    const inspector = chunkInspector(runtime)
    const verdict = await inspector.inspect({ type: 'text-delta', index: 0, text: 'mail alice@example.com' }, scope)
    expect(verdict.action).toBe('block')
    const merged = guardrailFacts(scope)
    expect(merged?.mode).toBe('block')
    expect(merged?.action).toBe('block')
    expect(merged?.hits).toMatchObject([{ ruleId: 'pii.email', channel: 'text', matches: 2 }])
  })

  it('preserves a degraded decision across a merge', async () => {
    const runtime = await runtimeWith([identity, guardrailPlugin({ mode: 'monitor' })])
    const scope = await scopeFor(runtime)
    setGuardrailFacts(scope, {
      mode: 'monitor',
      action: 'allow',
      surface: 'egressGuard',
      layer: 1,
      ruleIds: [],
      hits: [],
      redactions: 0,
      policyVersion: 'seed',
      degraded: true,
    })

    const inspector = chunkInspector(runtime)
    await inspector.inspect({ type: 'text-delta', index: 0, text: 'mail alice@example.com' }, scope)
    expect(guardrailFacts(scope)).toMatchObject({ surface: 'streamChunk', degraded: true })
  })
})

describe('the sliding window boundaries', () => {
  it('refuses a window limit that is not a non-negative integer', () => {
    expect(() => new SlidingWindow(-1)).toThrow(/non-negative integer/)
    expect(() => new SlidingWindow(1.5)).toThrow(/non-negative integer/)
  })

  it('drops the carry on reset', () => {
    const window = new SlidingWindow()
    window.push('contact alice@exa')
    window.reset()
    expect(window.buffered).toBe(0)
    expect(window.push('mple.com now').matches).toEqual([])
  })

  it('returns the chunk untouched when no match is selected for redaction', () => {
    const window = new SlidingWindow()
    const result = window.push('mail alice@example.com')
    expect(redactChunk(result, 'mail alice@example.com', [])).toBe('mail alice@example.com')
  })
})

describe('the Tier-A detector boundaries', () => {
  it('validates an IPv4 address octet by octet', () => {
    expect(scan('addr 10.0.0.1').map(match => match.ruleId)).toContain('pii.ipv4')
    expect(scan('addr 999.1.1.1').map(match => match.ruleId)).not.toContain('pii.ipv4')
  })

  it('validates an IBAN length and its digit body', () => {
    expect(scan('iban GB82WEST12345698765432').map(match => match.ruleId)).toContain('pii.iban')
    // The right shape and length band, but no digit after the country prefix.
    expect(scan('iban GB82ABCDEFG').map(match => match.ruleId)).not.toContain('pii.iban')
  })

  it('requires both a digit and a letter in a generic assignment', () => {
    expect(scan('password = "abcdefghijklmnop"').map(match => match.ruleId))
      .not.toContain('secret.generic-assignment')
    expect(scan('password = "abcdefghijklmnop1"').map(match => match.ruleId))
      .toContain('secret.generic-assignment')
  })

  it('rejects an SSN with an all-zero group or serial', () => {
    expect(scan('ssn 123-00-6789').map(match => match.ruleId)).not.toContain('pii.ssn')
    expect(scan('ssn 123-45-0000').map(match => match.ruleId)).not.toContain('pii.ssn')
  })

  it('doubles a card digit above nine in Luhn', () => {
    // A doubled 5 is 10, which the checksum folds back to 1.
    expect(luhn('5555555555554444')).toBe(true)
    expect(luhn('5555555555554445')).toBe(false)
  })

  it('rejects a USCC of the wrong length or an out-of-alphabet character', () => {
    expect(isUscc('123')).toBe(false)
    expect(isUscc('IIIIIIIIIIIIIIIIII')).toBe(false)
  })

  it('rejects a CN id that is not eighteen characters', () => {
    expect(isCnId('11010519491231002')).toBe(false)
  })

  it('scans nothing in an empty string', () => {
    expect(scan('')).toEqual([])
  })

  it('applies a rule whose pattern has no global flag', () => {
    const rule: GuardrailRule = { id: 'x.literal', category: 'pii', description: 'literal', pattern: /abc/ }
    expect(scan('xxabcxx', [rule]).map(match => match.ruleId)).toEqual(['x.literal'])
  })

  it('skips a pattern that matches the empty string', () => {
    const rule: GuardrailRule = { id: 'x.empty', category: 'pii', description: 'empty', pattern: /a*/g }
    expect(scan('bbb', [rule])).toEqual([])
  })

  it('accepts a match only when its predicate approves it', () => {
    const approved: GuardrailRule = {
      id: 'x.approved',
      category: 'pii',
      description: 'approves',
      pattern: /abc/g,
      accepts: value => value === 'abc',
    }
    const refused: GuardrailRule = { ...approved, id: 'x.refused', accepts: () => false }
    expect(scan('abc', [approved]).map(match => match.ruleId)).toEqual(['x.approved'])
    expect(scan('abc', [refused])).toEqual([])
  })

  it('orders same-start matches longest first', () => {
    const short: GuardrailRule = { id: 'x.short', category: 'pii', description: 'short', pattern: /abc/g }
    const long: GuardrailRule = { id: 'x.long', category: 'pii', description: 'long', pattern: /abcdef/g }
    expect(scan('abcdef', [short, long]).map(match => match.ruleId)).toEqual(['x.long', 'x.short'])
  })

  it('merges two spans that begin at the same offset longest first', () => {
    const matches: GuardrailMatch[] = [
      { ruleId: 'x.short', category: 'pii', start: 0, end: 5, value: 'abcde' },
      { ruleId: 'x.long', category: 'pii', start: 0, end: 9, value: 'abcdefghi' },
    ]
    expect(redactText('abcdefghij', matches)).toBe('[REDACTED:x.long]j')
  })

  it('returns the text unchanged when there is nothing to redact', () => {
    expect(redactText('plain text', [])).toBe('plain text')
  })

  it('extends a merged span when a later match reaches further', () => {
    const matches: GuardrailMatch[] = [
      { ruleId: 'x.outer', category: 'pii', start: 0, end: 5, value: 'abcde' },
      { ruleId: 'x.inner', category: 'pii', start: 3, end: 9, value: 'defgh' },
    ]
    expect(redactText('abcdefghij', matches)).toBe('[REDACTED:x.outer]j')
  })

  it('ignores a span contained by an earlier one', () => {
    const matches: GuardrailMatch[] = [
      { ruleId: 'x.outer', category: 'pii', start: 0, end: 10, value: 'abcdefghij' },
      { ruleId: 'x.inner', category: 'pii', start: 2, end: 5, value: 'cde' },
    ]
    expect(redactText('abcdefghij', matches)).toBe('[REDACTED:x.outer]')
  })

  it('ships a rule set the default scan can use without a caller-supplied one', () => {
    expect(scan('mail alice@example.com').map(match => match.ruleId)).toContain('pii.email')
    expect(defaultRules().length).toBeGreaterThan(0)
  })
})
