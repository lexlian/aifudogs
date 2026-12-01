// SPDX-License-Identifier: Apache-2.0
/**
 * One scan per request text.
 *
 * The `request` phase classifies the payload and `egressGuard` guards it, over
 * the same strings and with nothing in between that rewrites them. The scan is
 * therefore run once and its **unfiltered** matches reused — but the policy is
 * still resolved per surface, so a bundle swap between the phases changes
 * enforcement rather than being frozen with the cached matches.
 *
 * The proof is a counter, not a timer: an `accepts` predicate increments on
 * every evaluation, and the assertions name the exact number of evaluations one
 * scan of the request implies.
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
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { guardrailPlugin } from '../src/index.ts'
import type { GuardrailPolicySettings, GuardrailRule } from '../src/index.ts'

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

/** The three distinct texts the conversation carries: two contents, one tool call. */
const FIRST = 'PROBE first message'
const SECOND = 'PROBE second message'
const ARGUMENTS = '{"query":"PROBE tool call"}'

/** A conversation with two messages, the second carrying one tool call. */
function conversation(): GatewayRequest {
  return {
    ...request(FIRST),
    messages: [
      { role: 'user', content: FIRST },
      { role: 'assistant', content: SECOND, toolCalls: [{ id: 'call_1', name: 'search', arguments: ARGUMENTS }] },
    ],
  }
}

/** A counting rule that accepts every syntactic match, so evaluations are visible. */
function probe(id: string, category: string, token: string, onMatch: () => void): GuardrailRule {
  return {
    id,
    category,
    description: `A test detector that fires on ${token}.`,
    pattern: new RegExp(token, 'g'),
    accepts: () => {
      onMatch()
      return true
    },
  }
}

describe('one scan per request text', () => {
  it('scans each distinct request text once across the request and egress phases', async () => {
    let evaluations = 0
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({
        mode: 'monitor',
        rules: [probe('test.probe', 'pii', 'PROBE', () => { evaluations += 1 })],
      }),
    ])
    const scope = await scopeFor(runtime)
    const parsed = conversation()

    await runtime.run(scope, parsed, ['request'])
    // Three distinct texts: the two contents and the tool-call arguments.
    expect(evaluations).toBe(3)
    expect(scope.getData(DATA_CLASS_KEY)).toBe('confidential')

    await runtime.run(scope, parsed, ['egressGuard'])
    // The egress surface reused the matches: a second scan would have made 6.
    expect(evaluations).toBe(3)
    expect(guardrailFacts(scope)?.ruleIds).toEqual(['test.probe'])
    expect(guardrailFacts(scope)?.action).toBe('allow')
  })

  it('honours a bundle swap between the two phases instead of freezing the policy', async () => {
    let evaluations = 0
    let current: GuardrailPolicySettings = { mode: 'monitor' }
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({
        policySource: () => current,
        rules: [probe('test.probe', 'pii', 'PROBE', () => { evaluations += 1 })],
      }),
    ])
    const scope = await scopeFor(runtime)
    const parsed = conversation()

    await runtime.run(scope, parsed, ['request'])
    expect(evaluations).toBe(3)
    expect(scope.getData(DATA_CLASS_KEY)).toBe('confidential')

    // The bundle replaces the generation before egress runs. The reused matches
    // are unfiltered, so the policy resolved now decides what they mean.
    current = { mode: 'block' }
    await expect(runtime.run(scope, parsed, ['egressGuard']))
      .rejects.toMatchObject({ code: 'forbidden', details: { guardrail: true } })
    expect(evaluations).toBe(3)
  })

  it('re-filters the reused matches when a category is disabled between phases', async () => {
    let piiEvaluations = 0
    const alpha = probe('test.alpha', 'pii', 'ALPHA', () => { piiEvaluations += 1 })
    const beta = probe('test.beta', 'secret', 'BETA', () => {})
    let current: GuardrailPolicySettings = { mode: 'monitor' }
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ policySource: () => current, rules: [alpha, beta] }),
    ])
    const scope = await scopeFor(runtime)
    const parsed: GatewayRequest = {
      ...request('ALPHA BETA first'),
      messages: [
        { role: 'user', content: 'ALPHA BETA first' },
        { role: 'user', content: 'ALPHA BETA second' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"q":"ALPHA BETA"}' }] },
      ],
    }

    await runtime.run(scope, parsed, ['request'])
    expect(piiEvaluations).toBe(3)
    // Both families are enabled, and a secret hit is more sensitive than PII.
    expect(scope.getData(DATA_CLASS_KEY)).toBe('restricted')

    // The bundle disables the PII family: the cached matches must be filtered
    // by the enabled set resolved now, not by the one that scanned them.
    current = { mode: 'monitor', categories: { pii: 'off' } }
    await runtime.run(scope, parsed, ['egressGuard'])
    expect(piiEvaluations).toBe(3)
    expect(guardrailFacts(scope)?.ruleIds).toEqual(['test.beta'])
    expect(guardrailFacts(scope)?.hits.every(hit => hit.category === 'secret')).toBe(true)
  })
})
