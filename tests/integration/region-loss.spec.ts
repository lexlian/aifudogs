// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import type { KeyObject } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { RunningControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * A region loss is a degradation, not an outage (six-key design §3).
 *
 * The data plane's distributed input is the signed `GatewayConfigBundle`. It
 * keeps a last-known-good copy and reconnects with backoff, so this test removes
 * the control plane — the region's source — and proves:
 *
 * 1. requests keep being served under the last-known-good bundle;
 * 2. readiness stays green: the data plane does not take itself out of the pool
 *    because a *control* dependency is down;
 * 3. a first boot with no cache and no control plane fails loudly;
 * 4. when the control plane returns, a newly activated bundle is installed;
 * 5. a bundle signed by a key this data plane does not pin is refused, and the
 *    verified generation keeps serving.
 */

const cleanup: Array<() => Promise<void>> = []
const API_KEY = 'sk-gw-region-test'
const ADMIN_TOKEN = 'dr-admin'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-region-loss-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** A control plane over one workspace. `dev` generates/reuses a dev key. */
async function controlWith(
  directory: string,
  options: {
    readonly port?: number
    readonly signingKey?: string
    readonly kid?: string
    readonly deployEnv?: string
    readonly maxAttempts?: number
  } = {},
): Promise<RunningControlPlane> {
  const control = await startControlPlane({
    config: {
      deployEnv: options.deployEnv ?? 'dev',
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      deploymentConfig: {
        ...(options.maxAttempts === undefined ? {} : { maxAttempts: options.maxAttempts }),
      },
      controlPlane: {
        host: '127.0.0.1',
        port: options.port ?? 0,
        adminToken: ADMIN_TOKEN,
        database: join(directory, 'control.sqlite'),
        ...(options.signingKey === undefined
          ? {}
          : {
            config: {
              signingKey: options.signingKey,
              kid: options.kid ?? 'replacement-key',
            },
          }),
      },
    } as CliConfig,
    configPath: join(directory, 'control.config.yaml'),
  })
  // Disposing twice (an explicit stop plus the suite's cleanup) must be a
  // no-op: the SQLite handle is already closed.
  let disposed = false
  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    await control.dispose()
  }
  cleanup.push(dispose)
  return { ...control, dispose }
}

/** The priced mock descriptor every data plane in this suite serves (D69). */
const models: ModelDescriptor[] = [{
  id: 'mock-chat',
  capabilities: ['chat'],
  targets: [{ provider: 'mock', weight: 1 }],
  pricing: { inputPer1k: 1, outputPer1k: 1 },
}]

/** The data plane, configured to consume the one signed bundle. */
function dataPlaneConfig(
  directory: string,
  control: RunningControlPlane,
  options: { readonly publicKey?: string; readonly kid?: string } = {},
): CliConfig {
  const pins = bundlePinsOf(control, ADMIN_TOKEN)
  return withBundleChannel({
    host: '127.0.0.1',
    port: 0,
    dataDir: join(directory, 'data'),
    ledger: join(directory, 'data', 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'admin' })],
  }, {
    ...pins,
    ...(options.publicKey === undefined ? {} : { publicKey: options.publicKey }),
    ...(options.kid === undefined ? {} : { kid: options.kid }),
  }, {
    cachePath: join(directory, 'data', 'gateway-config.bundle.json'),
    instanceId: 'region-loss-plane',
  })
}

/** The active bundle version the control plane reports. */
async function activeVersion(base: string): Promise<number> {
  const response = await fetch(`${base}/admin/api/admin/bundle`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  })
  expect(response.status).toBe(200)
  return (await response.json() as { version: number }).version
}

/**
 * Retry a fetch across a just-restarted listener.
 *
 * A control plane rebound on the same port can reset the first connection
 * while the old socket finishes closing; that is a harness race, not a product
 * one, so the test retries instead of asserting on `ECONNRESET`.
 */
async function withRetry<T>(run: () => Promise<T>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await run()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

/** One chat request. */
async function chat(base: string): Promise<number> {
  return withRetry(async () => {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
    })
    // A body read keeps the connection from being reset by the next step.
    await response.text()
    return response.status
  })
}

/** Write a fresh Ed25519 private key the replacement control plane signs with. */
async function replacementKey(directory: string): Promise<string> {
  const { privateKey }: { privateKey: KeyObject } = generateKeyPairSync('ed25519')
  const path = join(directory, 'replacement-signing.pem')
  await writeFile(path, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  return path
}

describe('a region loss degrades but does not stop serving', () => {
  it('serves through a control-plane outage, then resumes bundle installs', async () => {
    const directory = await workspace()
    const first = await controlWith(directory)
    const config = dataPlaneConfig(directory, first)
    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models,
    })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1, { timeoutMs: 30_000 })
    expect(await chat(gateway.base)).toBe(200)

    // The region loses its control plane.
    await first.dispose()

    // The data plane keeps serving: the signed bundle is the last-known-good
    // copy, and readiness is about *this* instance.
    expect(await chat(gateway.base)).toBe(200)
    expect(await chat(gateway.base)).toBe(200)
    expect((await withRetry(() => fetch(`${gateway.base}/readyz`))).status).toBe(200)
    expect(gateway.bundleStatus()?.appliedVersion).toBe(1)

    // The control plane returns over the same database and signing key; the
    // stream reconnects and the next activated bundle installs.
    const second = await controlWith(directory, {
      port: Number(new URL(first.base).port),
    })
    const active = await withRetry(() => activeVersion(second.base))
    const draft = await fetch(`${second.base}/admin/api/admin/bundle/drafts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        document: { maxAttempts: 4 },
        actor: 'region-loss-test',
      }),
    })
    expect(draft.status).toBe(200)
    const created = await draft.json() as { version: number }
    expect(created.version).toBeGreaterThan(active)
    await activateLatestDraft(second.base, ADMIN_TOKEN, active)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => (status.appliedVersion ?? 0) > active, { timeoutMs: 30_000 })
    expect(await chat(gateway.base)).toBe(200)
  }, 90_000)

  it('refuses a bundle signed by a different key and keeps the last good one', async () => {
    const directory = await workspace()
    const first = await controlWith(directory)
    const config = dataPlaneConfig(directory, first)
    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models,
    })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1, { timeoutMs: 30_000 })
    expect(await chat(gateway.base)).toBe(200)

    // The region is restored with a different signing key. `test` does not
    // auto-sign, so the old (correctly signed) v1 keeps serving until a new
    // version is activated — and that version carries the wrong key.
    await first.dispose()
    const signingKey = await replacementKey(directory)
    const wrongKey = await controlWith(directory, {
      deployEnv: 'test',
      port: Number(new URL(first.base).port),
      signingKey,
      kid: 'replacement-key',
      maxAttempts: 4,
    })
    const active = await withRetry(() => activeVersion(wrongKey.base))
    const draft = await fetch(`${wrongKey.base}/admin/api/admin/bundle/drafts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ document: { maxAttempts: 5 }, actor: 'region-loss-test' }),
    })
    expect(draft.status).toBe(200)
    const created = await draft.json() as { version: number }
    await activateLatestDraft(wrongKey.base, ADMIN_TOKEN, active)

    // The stream reconnects with backoff and the bad signature is counted as a
    // named rejection; the verified generation is still the one serving.
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.lastRejection !== undefined, { timeoutMs: 30_000 })
    expect(gateway.bundleStatus()?.lastRejection?.code).toMatch(/tampered|unknown|sign/)
    expect(gateway.bundleStatus()?.appliedVersion).toBe(1)
    expect(created.version).toBeGreaterThan(active)
    expect(await chat(gateway.base)).toBe(200)
  }, 90_000)

  it('refuses a first boot with neither a cache nor a control plane', async () => {
    const directory = await workspace()
    const { publicKey } = generateKeyPairSync('ed25519')
    const config = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(directory, 'data'),
      accessPolicy: { authority: 'control-db', org: 'acme' },
      apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'admin' })],
    }, {
      url: 'http://127.0.0.1:1/admin/gateway-bundle/stream',
      token: 'x',
      kid: 'config-bundle-dev',
      publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    }, {
      cachePath: join(directory, 'data', 'missing.bundle.json'),
      instanceId: 'region-loss-first-boot',
    })
    // A first boot has no last-known-good. Starting anyway would be a gateway
    // that silently enforces no policy (AP8).
    await expect(startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models }))
      .rejects.toMatchObject({ diagnostic: { stage: 'config' } })
  }, 60_000)
})
