// SPDX-License-Identifier: Apache-2.0
/**
 * The typed entitlement pair fact crossing `authorize` → `route`.
 *
 * Narrow proof of the two gates: the decoded set equals the produced set for
 * every valid pair order, and a malformed fact fails closed **and loudly** at
 * the consumer instead of silently narrowing the key's grant set.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { GatewayError } from '@aifudogs/gateway-core'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { ENTITLEMENT_PAIRS_KEY, entitlementPairsFact, setEntitlementPairsFact } from '../src/policy.ts'
import { routePlugin } from '../src/route.ts'

const PROVIDERS = [{ id: 'p1', protocol: 'openai' as const }, { id: 'p2', protocol: 'openai' as const }]

/** A registry with one virtual model served by two providers. */
function registryOf(): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle(
    [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
    { providers: PROVIDERS, virtualModels: [{ id: 'v_chat', models: [{ model: 'chat' }] }] },
  )
  return registry
}

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-fact',
    action: 'chat:complete',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
    ...overrides,
  }
}

/** A runtime with only the route phase, so the fact is fed directly. */
async function routeOnly() {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(routePlugin({ registry: registryOf() }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, {
    requestId: 'req-fact',
    tenant: 'acme',
    principal: { tenant: 'acme', principalId: 'caller', roles: [] },
  })
  return { runtime, scope: handle.scope }
}

describe('the typed entitlement pair fact', () => {
  it('round-trips the exact produced pair order (decoded set == produced set)', () => {
    const cases: readonly (readonly { readonly provider: string; readonly model: string }[])[] = [
      [{ provider: 'p1', model: 'chat' }],
      [{ provider: 'p2', model: 'chat' }, { provider: 'p1', model: 'chat' }],
      [],
    ]
    for (const produced of cases) {
      const parsed = request()
      setEntitlementPairsFact(parsed, produced)
      expect(entitlementPairsFact(parsed)).toEqual(produced)
      // The wire form stays a JSON string for the audit trail and fixtures.
      expect(parsed.metadata.get(ENTITLEMENT_PAIRS_KEY)).toBe(JSON.stringify(produced))
    }
  })

  it('is absent when no authorize phase published it', () => {
    expect(entitlementPairsFact(request())).toBeUndefined()
  })

  it.each([
    ['not JSON', 'not-json'],
    ['not an array', '{}'],
    ['a non-object entry', JSON.stringify(['p1/chat'])],
    ['an entry with no provider', JSON.stringify([{ model: 'chat' }])],
    ['an entry with no model', JSON.stringify([{ provider: 'p1' }])],
  ])('fails closed and loudly on a malformed fact (%s)', (_name, raw) => {
    const parsed = request({ metadata: new Map([[ENTITLEMENT_PAIRS_KEY, raw]]) })
    expect(() => entitlementPairsFact(parsed)).toThrowError(GatewayError)
    try {
      entitlementPairsFact(parsed)
    } catch (error) {
      expect(error).toMatchObject({ code: 'internal' })
    }
  })

  it('makes the route phase fail closed and loudly on a malformed fact', async () => {
    const { runtime, scope } = await routeOnly()
    const parsed = request({
      metadata: new Map([[ENTITLEMENT_PAIRS_KEY, JSON.stringify([{ provider: 'p1' }])]]),
    })
    await expect(runtime.run(scope, parsed, ['route'])).rejects.toMatchObject({ code: 'internal' })
  })

  it('keeps the valid grant set identical across the fact boundary on the route', async () => {
    const { runtime, scope } = await routeOnly()
    const produced = [{ provider: 'p2', model: 'chat' }]
    const parsed = request()
    setEntitlementPairsFact(parsed, produced)
    await runtime.run(scope, parsed, ['route'])
    expect(parsed.candidates?.map(candidate => `${candidate.provider}/${candidate.gatewayModel}`))
      .toEqual(['p2/chat'])
  })
})
