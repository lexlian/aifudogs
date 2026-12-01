// SPDX-License-Identifier: Apache-2.0
/**
 * Registry generations and key entitlements (design §3.2.1, §6.3; test plan
 * properties 9, 10 and 11).
 *
 * A format-3 bundle carries `virtualModels`. The installer must forward them
 * verbatim, clear them when the signed generation declares none, and refuse an
 * older-format bundle **whole** rather than installing its models and dropping
 * the virtual models every key is entitled through (D87). The reader accepts
 * only format 3, so a format-2 bundle — the v2 `groups` payload — is refused
 * rather than mis-read as "no virtual models".
 *
 * The second case bypasses the control API's empty-key guard on purpose: a
 * signed generation without the key's virtual model is installed directly, and
 * the data plane must fail the request closed rather than answer `200 []`.
 */

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { Ed25519Signer, Ed25519Verifier } from '@aifudogs/gateway-audit'
import {
  buildRegistryBundle,
  ModelRegistry,
  registryBundlePayload,
  RegistryBundleInstaller,
} from '@aifudogs/gateway-registry'
import type { ModelDescriptor, ModelProvider, RegistryBundle, VirtualModel } from '@aifudogs/gateway-registry'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-gen-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The registry generation a running data plane reports on `/readyz`. */
async function installedGeneration(base: string): Promise<number | undefined> {
  const response = await fetch(`${base}/readyz`)
  if (!response.ok) return undefined
  const body = await response.json() as { registry?: { installedGeneration?: number; lastRejection?: unknown } }
  return body.registry?.installedGeneration
}

/** The election facts the installer cases share. */
const PROVIDERS: readonly ModelProvider[] = [{ id: 'p1', protocol: 'openai' }]

const MODELS: readonly ModelDescriptor[] = [{
  id: 'chat',
  capabilities: ['chat'],
  targets: [{ provider: 'p1' }],
}]

const VIRTUAL_MODELS: readonly VirtualModel[] = [{ id: 'grp_all', models: [{ model: 'chat' }] }]

describe('the signed registry bundle carries virtual models (D87)', () => {
  it('installs virtual models, clears them when the generation has none, and refuses format 2 whole', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const signer = new Ed25519Signer({
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      kid: 'generation-test',
    })
    const verifier = new Ed25519Verifier({
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }),
      kid: 'generation-test',
    })
    const registry = new ModelRegistry([], { providers: PROVIDERS })
    const installer = new RegistryBundleInstaller({ registry, verifier })

    const first = buildRegistryBundle({
      generation: 1,
      providers: PROVIDERS,
      models: MODELS,
      virtualModels: VIRTUAL_MODELS,
    }, signer)
    // v3 §6.3: format 3, and the VM list travels under `virtualModels`.
    expect(first.format).toBe(3)
    expect(first.virtualModels).toEqual(VIRTUAL_MODELS)
    expect(installer.install(first)).toMatchObject({ applied: true, generation: 1 })
    expect(registry.virtualModel('grp_all')).toEqual({ id: 'grp_all', models: [{ model: 'chat' }] })

    // A format-3 producer always writes the list; omitting the source's virtual
    // models means the signed generation declares none.
    const cleared = buildRegistryBundle({
      generation: 2,
      providers: PROVIDERS,
      models: MODELS,
    }, signer)
    expect(installer.install(cleared)).toMatchObject({ applied: true, generation: 2 })
    expect(registry.virtualModels).toEqual([])
    expect(registry.virtualModel('grp_all')).toBeUndefined()

    // Put the virtual model back so the last-known-good state is testable.
    const restored = buildRegistryBundle({
      generation: 3,
      providers: PROVIDERS,
      models: MODELS,
      virtualModels: VIRTUAL_MODELS,
    }, signer)
    expect(installer.install(restored)).toMatchObject({ applied: true, generation: 3 })
    expect(registry.virtualModel('grp_all')).toBeDefined()

    // A signed format-2 bundle — the v2 payload, whose VM list is spelled
    // `groups`: the format-3 reader refuses the envelope before it ever reaches
    // `applyBundle`, so the models are not installed without the virtual
    // models (the downgrade the format bump exists to stop).
    const formatTwo = { ...restored, format: 2 } as unknown as RegistryBundle
    const signedFormatTwo: RegistryBundle = {
      ...formatTwo,
      signature: signer.sign(registryBundlePayload(formatTwo)),
    }
    const refused = installer.install(signedFormatTwo)
    expect(refused).toMatchObject({
      applied: false,
      generation: 3,
      rejection: { code: 'malformed' },
    })
    expect(installer.installedGeneration).toBe(3)
    expect(registry.generation).toBe('gen-3')
    expect(registry.virtualModel('grp_all')).toBeDefined()
    expect(registry.all.map(model => model.id)).toEqual(['chat'])
  })
})

describe('a generation that empties a referencing key fails closed', () => {
  it('refuses the model list and the chat request instead of serving an empty list', async () => {
    const directory = await workspace()
    const adminToken = 'generation-admin'
    const p1 = await startFakeUpstream({ id: 'p1' })
    cleanup.push(() => p1.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
      virtualModels: [{ id: 'grp_all', models: [{ model: 'chat', providers: ['p1'] }] }],
    })

    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        // These cases assert the reviewed draft flow. Dev now defaults to
        // strictVersionMode off, so pin the mode this suite exercises.
        gatewayBundle: {
          url: 'http://127.0.0.1:9080/admin/gateway-bundle/stream',
          publicKeys: {},
          strictVersionMode: true,
        },

        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: { host: '127.0.0.1', port: 0, adminToken },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())

    const config: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      accessPolicy: { authority: 'control-db', org: 'acme' },
      apiKeys: [entitledApiKey({
        key: 'sk-gw-generation',
        tenant: 'acme',
        virtualModels: ['grp_all'],
        operations: ['models:list', 'chat:complete'],
      })],
      egress: { allowPrivate: true },
    }, bundlePinsOf(control, adminToken), {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'generation-entitlements-plane',
    })
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1, { timeoutMs: 10_000 })

    const before = await fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-generation' },
    })
    expect(before.status).toBe(200)

    // Publish a new unsigned generation with no virtual models. The control
    // route stages a bundle draft; activation is the operator step that makes
    // it installable.
    const published = await fetch(`${control.base}/admin/api/admin/registry/bundle`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        providers: [{ id: 'p1', protocol: 'openai', baseUrl: p1.baseUrl, credentialRef: 'P1_API_KEY' }],
        models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }] }],
        virtualModels: [],
      }),
    })
    expect(published.status).toBe(200)
    const generation = await published.json() as { generation: number; draftVersion?: number }
    expect(generation.generation).toBe(2)
    await activateLatestDraft(control.base, adminToken, 1)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 2, { timeoutMs: 10_000 })

    const listed = await fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: 'Bearer sk-gw-generation' },
    })
    expect(listed.status).toBe(503)
    expect(await listed.json()).toMatchObject({
      error: { code: 'unavailable', details: { code: 'no_entitlement_generation' } },
    })

    const called = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-generation' },
      body: JSON.stringify({ model: 'grp_all', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(called.status).toBe(503)
    expect(await called.json()).toMatchObject({
      error: { code: 'unavailable', details: { code: 'no_entitlement_generation' } },
    })
    // Admission refused before any provider was dialled.
    expect(p1.requests).toBe(0)
  })
})
