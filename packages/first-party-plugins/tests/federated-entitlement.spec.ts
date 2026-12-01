// SPDX-License-Identifier: Apache-2.0
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import { createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest } from '@aifudogs/gateway-core'
import {
  LocalIdentity,
  entitlementFromRules,
} from '@aifudogs/gateway-identity'
import type { FederatedClaims, FederatedEntitlementRule, FederatedVerifier } from '@aifudogs/gateway-identity'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, VirtualModel } from '@aifudogs/gateway-registry'
import { localIdentityPlugin, policyPlugin, routePlugin } from '../src/index.ts'

/**
 * A federated credential reaches the entitlement gate.
 *
 * The data plane already authorizes on the principal's lists; what was missing
 * was any way for an OIDC or service-account principal to have them. These
 * cases drive the real `localIdentityPlugin` → `auth` → `authorize` → `route`
 * path: a caller whose claims match a rule is admitted and routed, and one
 * whose claims match nothing is refused `403 no_covering_grant` — fail closed,
 * with no default grant.
 */

const TOKEN = 'an-idp-token'

const PROVIDERS: readonly ModelProvider[] = [{ id: 'p1', protocol: 'openai' }]
const MODELS: readonly ModelDescriptor[] = [
  { id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] },
]
const VIRTUAL_MODELS: readonly VirtualModel[] = [
  { id: 'v_chat', models: [{ model: 'chat', providers: ['p1'] }] },
]

/** A registry over the fixture, installed through the bundle boundary. */
function registryOf(): ModelRegistry {
  const registry = new ModelRegistry([], { providers: PROVIDERS })
  registry.applyBundle(MODELS, { providers: PROVIDERS, virtualModels: VIRTUAL_MODELS })
  return registry
}

const RULES: readonly FederatedEntitlementRule[] = [{
  claim: 'groups',
  values: ['llm-users'],
  virtualModels: ['v_chat'],
  operations: ['chat:complete'],
}]

/** The IdP's answer: a human with one group claim. */
const CLAIMS: FederatedClaims = {
  principalId: 'user-1',
  principalType: 'user',
  orgId: 'acme',
  attributes: { groups: ['llm-users'] },
}

/** Prove the fixed claims, so the test owns the token, not the verifier. */
const verifier: FederatedVerifier = {
  async verify(token: string) {
    return token === TOKEN ? CLAIMS : undefined
  },
}

/** A request the runtime can run. */
function request(): GatewayRequest {
  return {
    requestId: 'req-federated',
    action: 'chat:complete',
    model: 'v_chat',
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    metadata: new Map(),
  }
}

/** One running runtime over a registry and a federated identity. */
interface Fixture {
  readonly runtime: GatewayRuntime
  readonly scope: RequestScope
}

/**
 * Build a runtime that admits the federated bearer and runs the real gate.
 * @param rules - the claim rules the deployment declares.
 * @returns the runtime and the admitted scope.
 */
async function fixture(rules: readonly FederatedEntitlementRule[]): Promise<Fixture> {
  const registry = registryOf()
  const identity = new LocalIdentity({
    document: { version: 2, org: { orgId: 'acme' }, keys: [] },
    oidc: verifier,
    // The composition root's evaluator, in one line: the union of the matching
    // rules, and nothing when none matches.
    entitlements: claims => entitlementFromRules(claims, rules),
  })
  const plugins: GatewayPlugin[] = [
    localIdentityPlugin(identity),
    policyPlugin({ registry }),
    routePlugin({ registry }),
  ]
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  for (const plugin of plugins) runtime.use(plugin)
  await runtime.ready()
  const outcome = await runtime.admit({
    requestId: 'req-federated',
    headers: { authorization: `Bearer ${TOKEN}` },
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  if (!outcome.ok) throw new Error(`admission failed: ${outcome.reason}`)
  const handle = await createRequestScope(ctx, {
    requestId: 'req-federated',
    tenant: outcome.tenant,
    principal: outcome.principal,
    carry: outcome.state,
  })
  return { runtime, scope: handle.scope }
}

describe('a federated principal at the entitlement gate', () => {
  it('is admitted and served through a mapped entitlement', async () => {
    const test = await fixture(RULES)
    expect(test.scope.principal.credentialFamily).toBe('oidc')
    expect(test.scope.principal.virtualModels).toEqual(['v_chat'])
    expect(test.scope.principal.operations).toEqual(['chat:complete'])
    const parsed = request()
    await test.runtime.run(test.scope, parsed, ['authorize', 'route'])
    // The route phase wrote the resolved candidate: the call is served.
    expect(parsed.route?.model).toBe('chat')
  })

  it('is refused no_covering_grant when no rule maps its claims', async () => {
    // The same token, the same identity: only the rules differ. Nothing matches
    // `groups: ['llm-users']`, so the chain carries no entitlement and the gate
    // refuses it exactly as it refuses an unentitled key.
    const test = await fixture([{
      claim: 'groups',
      values: ['llm-admins'],
      virtualModels: ['v_chat'],
      operations: ['chat:complete'],
    }])
    expect(test.scope.principal.credentialFamily).toBe('oidc')
    expect(test.scope.principal.virtualModels).toBeUndefined()
    expect(test.scope.principal.operations).toBeUndefined()
    await expect(test.runtime.run(test.scope, request(), ['authorize']))
      .rejects.toMatchObject({ code: 'forbidden', details: { code: 'no_covering_grant' } })
  })
})
