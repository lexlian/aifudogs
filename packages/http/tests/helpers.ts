// SPDX-License-Identifier: Apache-2.0
/**
 * Shared test fixtures for the data plane.
 *
 * The gateway has no anonymous mode (D31), so every test server registers an
 * identity plugin and every data-plane request carries a key. Keeping both in
 * one place means a suite cannot accidentally pass by being unauthenticated.
 */

import { apiKeyIdentity } from '@aifudogs/gateway-first-party-plugins'
import type { DevApiKey } from '@aifudogs/gateway-first-party-plugins'
import type { GatewayPlugin } from '@aifudogs/gateway-plugin'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'

/** The key every data-plane test presents. */
export const TEST_API_KEY = 'sk-gw-test-key'

/** The tenant the test key belongs to. */
const TEST_TENANT = 'acme'

/**
 * The operations a test key holds.
 *
 * Model groups v2 made the key's entitlement the data-plane authority, so a
 * fixture key must be granted what its test asks for. This is every
 * model-supported operation plus discovery; the gateway-owned `files:*`,
 * `batches:*` and `fine_tuning:*` families are deliberately absent (`All`
 * never implies them either).
 */
const TEST_OPERATIONS: readonly string[] = [
  'models:list',
  'chat:complete',
  'messages:complete',
  'responses:create',
  'embeddings:create',
  'rerank:create',
  'images:generate',
  'images:edit',
  'audio:speech',
  'audio:transcribe',
  'audio:translate',
  'video:generate',
  'moderations:create',
  'realtime:connect',
  'tokenize:count',
]

/** The virtual model every fixture registry declares over all of its models. */
export const TEST_GROUP = 'grp_all'

/** The identity plugin every test server registers. */
export function testIdentity(overrides: Partial<DevApiKey> = {}): GatewayPlugin {
  return apiKeyIdentity({
    keys: [{
      key: TEST_API_KEY,
      tenant: TEST_TENANT,
      principalId: 'tester',
      roles: ['admin'],
      // The entitlement is the authority, not the role. The VM ref is
      // live, so a test that registers another model after boot can grant it by
      // editing the VM. `groups` is the one-release key-record alias; the
      // dev-key fixture type still names it.
      groups: [TEST_GROUP],
      operations: TEST_OPERATIONS,
      ...overrides,
    }],
  })
}

/**
 * Build a registry that every fixture key is entitled through.
 *
 * `grp_all` names every model the suite registers, which is the catalogue the
 * key's direct refs are validated against. Tests that exercise
 * entitlement itself build their own registry.
 * @param models - the descriptors.
 * @param options - declared providers and a clock.
 * @returns the registry, with `grp_all` installed.
 */
export function entitledRegistry(
  models: readonly ModelDescriptor[],
  options: { readonly providers?: readonly ModelProvider[]; readonly now?: () => Date } = {},
): ModelRegistry {
  const providers: ModelProvider[] = [...(options.providers ?? [])]
  const known = new Set(providers.map(provider => provider.id))
  for (const model of models) {
    for (const target of model.targets) {
      if (!known.has(target.provider)) {
        known.add(target.provider)
        providers.push({ id: target.provider, protocol: 'openai' })
      }
    }
  }
  const registry = new ModelRegistry([], {
    providers,
    ...(options.now !== undefined ? { now: options.now } : {}),
  })
  registry.applyBundle(models, {
    providers,
    virtualModels: [{ id: TEST_GROUP, models: models.map(model => ({ model: model.id })) }],
    // Keep the generation counter where a bare `new ModelRegistry` left it, so
    // a status snapshot a test asserts on does not move because of the fixture.
    generation: 'gen-0',
  })
  return registry
}

/** The headers a data-plane request needs. */
export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TEST_API_KEY}`, ...extra }
}

/**
 * `fetch` with the test key on every `/v1/*` request.
 *
 * A suite that wants to assert a refusal calls `globalThis.fetch` instead, so
 * "unauthenticated" is always an explicit choice in the test rather than an
 * accident of the helper.
 * @param input - the URL or request.
 * @param init - the request init.
 * @returns the response.
 */
export function dataPlaneFetch(
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  if (!url.includes('/v1/')) return globalThis.fetch(input, init)
  const headers = { ...authHeaders(), ...(init?.headers as Record<string, string> | undefined) }
  return globalThis.fetch(input, { ...init, headers })
}
