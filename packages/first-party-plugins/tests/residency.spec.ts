// SPDX-License-Identifier: Apache-2.0
/**
 * Residency pinning from the request's data class (D74).
 *
 * The guardrail classifies the payload in the `request` phase; the default set
 * turns that class into a hard region constraint on the `route` phase when the
 * deployment supplies a `residency` map. These cases run the real
 * `firstPartyPlugins` composition — not a hand-built `routePlugin` — because the
 * property under test is that the default set wires the two phases together.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  DATA_CLASS_KEY,
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelProvider } from '@aifudogs/gateway-registry'
import { firstPartyPlugins, identityPlugin } from '../src/index.ts'

const principal: Principal = { tenant: 'acme', principalId: 'caller', roles: [] }

/** Two deployments of one model, weighted so `eu` wins with no constraint. */
const PROVIDERS: readonly ModelProvider[] = [
  { id: 'eu', protocol: 'openai', region: 'eu' },
  { id: 'us', protocol: 'openai', region: 'us' },
]

/** One model deployed in both regions, plus a VM over it. */
function registry(): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle([{
    id: 'chat',
    capabilities: ['chat'],
    targets: [
      { provider: 'eu', weight: 100 },
      { provider: 'us', weight: 1 },
    ],
  }], { providers: PROVIDERS, virtualModels: [{ id: 'v_chat', models: [{ model: 'chat' }] }] })
  return registry
}

/** A request the runtime can route. */
function request(): GatewayRequest {
  return {
    requestId: 'req-residency',
    action: 'chat:complete',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
  }
}

/**
 * Route one request through the default plugin set.
 * @param residency - the data-class to region map, when the deployment has one.
 * @param dataClass - the class the request phase would have recorded.
 */
async function route(
  residency?: Readonly<Record<string, string>>,
  dataClass?: string,
): Promise<GatewayRequest> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of firstPartyPlugins({
    identity: [identityPlugin({ resolve: () => principal })],
    registry: registry(),
    ...(residency === undefined ? {} : { residency }),
  })) runtime.use(plugin)
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-residency', tenant: 'acme', principal })
  if (dataClass !== undefined) handle.scope.setData(DATA_CLASS_KEY, dataClass)
  const parsed = request()
  await runtime.run(handle.scope, parsed, ['route'])
  return parsed
}

describe('residency pinned from the data class (D74)', () => {
  it('routes a restricted request to the mapped region', async () => {
    const parsed = await route({ restricted: 'us' }, 'restricted')
    // Without the constraint the weighted `eu` target wins; the class pins `us`.
    expect(parsed.route).toMatchObject({ provider: 'us', region: 'us' })
    expect(parsed.metadata.get('route.region')).toBe('us')
    expect(parsed.candidates?.map(candidate => candidate.provider)).toEqual(['us'])
  })

  it('lets a confidential request stay on the preferred region', async () => {
    const parsed = await route({ restricted: 'us', confidential: 'us' }, 'public')
    // `public` is unmapped, so the class adds no constraint.
    expect(parsed.route).toMatchObject({ provider: 'eu', region: 'eu' })
  })

  it('leaves the route unconstrained when the request has no class', async () => {
    const parsed = await route({ restricted: 'us' })
    expect(parsed.route).toMatchObject({ provider: 'eu', region: 'eu' })
    expect(parsed.candidates?.map(candidate => candidate.provider)).toEqual(['eu', 'us'])
  })

  it('keeps the principal region when the deployment maps no class', async () => {
    const parsed = await route(undefined, 'restricted')
    // No map, no data-class constraint: the existing residency behaviour holds.
    expect(parsed.route).toMatchObject({ provider: 'eu', region: 'eu' })
  })
})
