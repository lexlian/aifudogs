// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { routePlugin } from '../src/index.ts'

/**
 * The route phase's residency source (D74).
 *
 * Residency is a hard filter: a target outside the caller's region is not a
 * preference to weigh, it is ineligible. The main suite covers the fixed-string
 * constraint and the principal's own region; these cases cover the injected
 * reader, which is the only shape that can vary per request.
 */

const principal: Principal = { tenant: 'acme', principalId: 'caller', roles: [] }

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    ...overrides,
  }
}

/** A registry whose one model is deployed in two regions, in a virtual model. */
function registry(): ModelRegistry {
  const providers = [
    { id: 'eu', protocol: 'openai' as const, region: 'eu' },
    { id: 'us', protocol: 'openai' as const, region: 'us' },
  ]
  const registry = new ModelRegistry([], { providers })
  registry.applyBundle([{
    id: 'chat',
    capabilities: ['chat'],
    targets: [
      { provider: 'eu', region: 'eu', weight: 100 },
      { provider: 'us', region: 'us', weight: 1 },
    ],
  }], { providers, virtualModels: [{ id: 'v_chat', models: [{ model: 'chat' }] }] })
  return registry
}

/** Run the route phase once with the given plugin options. */
async function route(
  options: Omit<Parameters<typeof routePlugin>[0], 'registry'>,
): Promise<{ parsed: GatewayRequest; scope: Awaited<ReturnType<typeof createRequestScope>>['scope'] }> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(routePlugin({ registry: registry(), ...options }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  const parsed = request()
  await runtime.run(handle.scope, parsed, ['route'])
  return { parsed, scope: handle.scope }
}

describe('the route residency reader (D74)', () => {
  it('reads the region from an injected reader, per request', async () => {
    const seen: string[] = []
    const { parsed } = await route({
      region: (_scope, request_) => {
        seen.push(request_.model)
        return 'us'
      },
    })
    // The reader was consulted with the request it is constraining.
    expect(seen).toEqual(['v_chat'])
    expect(parsed.route).toMatchObject({ provider: 'us', region: 'us' })
    expect(parsed.metadata.get('route.region')).toBe('us')
  })

  it('treats an empty region from the reader as no constraint', async () => {
    // An empty string is "this deployment has no residency opinion", not a
    // region nothing can match: the weighted target wins unfiltered.
    const { parsed } = await route({ region: () => '' })
    expect(parsed.route).toMatchObject({ provider: 'eu', region: 'eu' })
    expect(parsed.candidates?.map(candidate => candidate.provider)).toEqual(['eu', 'us'])
  })
})
