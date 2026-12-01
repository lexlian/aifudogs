// SPDX-License-Identifier: Apache-2.0
/**
 * The live guardrail policy source.
 *
 * A policy bundle can change what the guard enforces while the plugin stays
 * registered. The plugin must therefore re-read its policy on every request and
 * every streamed chunk — resolving once at `apply()` would leave a bundle swap
 * unenforced until the process restarted (AP8: degrade visibly, never
 * silently, and never pretend the swap took effect).
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  guardrailFacts,
  runChunkWaterfall,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { GatewayError } from '@aifudogs/gateway-core'
import { guardrailPlugin } from '../src/index.ts'
import type { GuardrailPolicySettings } from '../src/index.ts'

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

/** Admit and mint a fresh request scope. */
async function scopeFor(runtime: GatewayRuntime) {
  const outcome = await runtime.admit({
    requestId: 'req-policy-source',
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  return (await createRequestScope(new Context(), {
    requestId: 'req-policy-source',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })).scope
}

/** A request the runtime can run. */
function request(content: string): GatewayRequest {
  return {
    requestId: 'req-policy-source',
    model: 'mock-chat',
    messages: [{ role: 'user', content }],
    stream: true,
    metadata: new Map(),
  }
}

const CARD = 'card 4111 1111 1111 1111'

describe('the live guardrail policy source', () => {
  it('applies a bundle swap on the next request without re-registering', async () => {
    // The bundle's current generation, mutated by the test in place of a swap.
    let current: GuardrailPolicySettings = { mode: 'monitor' }
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ policySource: () => current }),
    ])

    // Generation 1: monitor flags the card and lets the request through.
    const monitored = await scopeFor(runtime)
    const allowed = request(CARD)
    await runtime.run(monitored, allowed, ['egressGuard'])
    expect(allowed.messages[0]!.content).toBe(CARD)
    expect(guardrailFacts(monitored)?.action).toBe('allow')
    expect(guardrailFacts(monitored)?.ruleIds).toContain('pii.credit-card')

    // Generation 2: the same registered plugin now blocks, on the next request.
    current = { mode: 'block' }
    const blocked = await scopeFor(runtime)
    await expect(runtime.run(blocked, request(CARD), ['egressGuard']))
      .rejects.toMatchObject({ code: 'forbidden', details: { guardrail: true } })
    await expect(runtime.run(await scopeFor(runtime), request(CARD), ['egressGuard']))
      .rejects.toBeInstanceOf(GatewayError)
  })

  it('applies a bundle swap on the next streamed chunk', async () => {
    let current: GuardrailPolicySettings = { mode: 'monitor' }
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ policySource: () => current }),
    ])
    const source = async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'card 4111 1111 1111 1111' }
    }

    // Monitored: the chunk survives and the hit is recorded.
    const monitored = await scopeFor(runtime)
    await runtime.run(monitored, request('hi'), ['egressGuard'])
    const inspectors = runtime.chunkInspectors().map(entry => entry.inspector)
    const out: StreamChunk[] = []
    for await (const chunk of runChunkWaterfall(source(), inspectors, monitored)) out.push(chunk)
    expect(out).toHaveLength(1)
    expect(guardrailFacts(monitored)?.action).toBe('allow')

    // Blocked: the same inspector, a fresh request, terminates the stream.
    current = { mode: 'block' }
    const blocked = await scopeFor(runtime)
    await runtime.run(blocked, request('hi'), ['egressGuard'])
    await expect((async () => {
      for await (const _chunk of runChunkWaterfall(source(), inspectors, blocked)) {
        // consume
      }
    })()).rejects.toThrow(/blocked by the content guardrail/)
  })

  it('falls back to the static options when the source returns undefined', async () => {
    const runtime = await runtimeWith([
      identity,
      guardrailPlugin({ mode: 'block', policySource: () => undefined }),
    ])
    const scope = await scopeFor(runtime)
    await expect(runtime.run(scope, request(CARD), ['egressGuard']))
      .rejects.toBeInstanceOf(GatewayError)
    expect(guardrailFacts(scope)?.action).toBe('block')
  })
})
