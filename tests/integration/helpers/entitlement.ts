// SPDX-License-Identifier: Apache-2.0
/**
 * Entitlement fixtures for the integration suites (virtual models v3).
 *
 * Two facts hold under every suite here:
 *
 * 1. A request names one of **two address forms** — `<provider>/<model>` (a
 *    pin) or `<virtual_model>` (the VM ring) — and a bare model id, a bare
 *    provider and `<vm>/<model>` are `404` (v3 §1.1).
 * 2. The data plane's authority is the **key's entitlement**, so a fixture key
 *    must name a virtual model (or direct refs) and the operations it holds.
 *    The deployment's `registry.yaml` is where that virtual model is declared,
 *    because a model — and a VM — is a registry fact, defined once, never in
 *    the deployment config.
 *
 * `startGateway` reads `registry.yaml` beside its config path, so a suite that
 * wants an entitled key writes the file here instead of leaning on the built-in
 * default catalogue (which declares no virtual model, and therefore entitles no
 * key).
 */

import type { ApiKeyConfig } from '../../../packages/cli/src/config.ts'
import { writeRegistry } from './registry.ts'

/** The virtual model every integration fixture key is entitled through. */
const INTEGRATION_VM = 'grp_all'

/**
 * The operations an integration fixture key holds.
 *
 * Named rather than `['All']`: these suites exercise specific operations, and a
 * named list makes each test's grant explicit. (`All` would also work: it
 * expands to the model-supported operations plus `models:list`, never a
 * gateway-owned verb.) The gateway-owned families are absent on purpose — no
 * suite here serves files, batches or fine-tuning.
 */
const INTEGRATION_OPERATIONS: readonly string[] = [
  'models:list',
  'chat:complete',
  'messages:complete',
  'responses:create',
  'embeddings:create',
  'tokenize:count',
]

/** One provider the fixture registry declares. */
export interface FixtureProvider {
  /** The provider id a target names. */
  readonly id: string
  /** The endpoint, when the fixture dials a real stub. */
  readonly baseUrl?: string
}

/** A fixture key: the deployment's `ApiKeyConfig` plus the v3 entitlement. */
export type EntitledApiKey = ApiKeyConfig & {
  readonly models?: readonly string[]
  readonly virtualModels: readonly string[]
  readonly operations: readonly string[]
}

/**
 * A development key carrying the fixture entitlement.
 *
 * A key carries no role at all (v3 §3.1/§3.4): what it may call is its
 * entitlement, and console authority is a session's. The fixture therefore
 * names only the grant.
 * @param input - the key, tenant and optional entitlement.
 * @returns the key record the config carries.
 */
export function entitledApiKey(input: {
  readonly key: string
  readonly tenant: string
  readonly principalId?: string
  readonly budgetTag?: string
  /** Direct refs, when the suite needs a key narrower than `grp_all`. */
  readonly models?: readonly string[]
  /** The virtual models the key holds; defaults to `grp_all`. */
  readonly virtualModels?: readonly string[]
  /** @deprecated Use {@link virtualModels}; accepted as a one-release alias. */
  readonly groups?: readonly string[]
  /** The operations the key holds; defaults to {@link INTEGRATION_OPERATIONS}. */
  readonly operations?: readonly string[]
}): EntitledApiKey {
  const { groups: _groups, virtualModels: _virtualModels, models: _models, operations: _operations, ...rest } = input
  return {
    ...rest,
    models: input.models ?? [],
    virtualModels: input.virtualModels ?? input.groups ?? [INTEGRATION_VM],
    operations: input.operations ?? INTEGRATION_OPERATIONS,
  }
}

/**
 * Write the registry file a deployment reads, with `grp_all` over `modelIds`.
 *
 * The file is authoritative when a suite does not inject descriptors; when it
 * does inject them, the file's model list is replaced but its **virtual models**
 * are not, so the ids must match. The virtual model is the key's entitlement.
 * @param directory - the directory that holds the deployment config.
 * @param modelIds - the model ids the suite serves.
 * @param providers - the providers the file declares; defaults to the built-in mock.
 */
export async function writeIntegrationRegistry(
  directory: string,
  modelIds: readonly string[],
  providers: readonly FixtureProvider[] = [{ id: 'mock' }],
): Promise<void> {
  await writeRegistry(directory, {
    providers: providers.map(provider => ({
      id: provider.id,
      ...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
    })),
    models: modelIds.map(id => ({
      id,
      capabilities: ['chat'],
      targets: [{ provider: providers[0]?.id ?? 'mock' }],
    })),
    // An omitted provider list means every target of the model, which is the
    // one provider the fixture declares; the VM ref is the key's entitlement.
    virtualModels: [{ id: INTEGRATION_VM, models: modelIds.map(id => ({ model: id })) }],
  })
}
