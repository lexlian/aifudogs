// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * Policy distribution, end to end (D37; six-key design §3/§10.6).
 *
 * The signed `GatewayConfigBundle` is the only policy channel: an admin write
 * stages a draft, the operator validates and activates it, and the running data
 * plane installs the `accessPolicy` section without a restart. A removal clears
 * the rule on the next bundle, and an unreachable control plane keeps the last
 * verified section rather than dropping every request.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-policy-dist-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** The priced model the data plane serves. */
const models: ModelDescriptor[] = [{
  id: 'mock-chat',
  capabilities: ['chat'],
  targets: [{ provider: 'mock', weight: 1 }],
  pricing: { inputPer1k: 1, outputPer1k: 1 },
}]

describe('policy distribution over the signed gateway config bundle', () => {
  it('stages a delegation, applies a removal, and keeps the last good bundle', async () => {
    const directory = await workspace()
    const adminToken = 'policy-admin'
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
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          adminToken,
        },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    let controlClosed = false
    const closeControl = async (): Promise<void> => {
      if (controlClosed) return
      controlClosed = true
      await control.dispose()
    }
    cleanup.push(closeControl)

    const pins = bundlePinsOf(control, adminToken)
    const config: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      apiKeys: [entitledApiKey({ key: 'sk-gw-policy', tenant: 'acme', principalId: 'delegated' })],
    }, pins, {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'policy-distribution-plane',
    })
    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models,
    })
    cleanup.push(() => gateway.dispose())

    const chat = async (): Promise<number> => (await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-policy' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })).status

    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1)
    // The key's entitlement is the data-plane grant, and the bundle only
    // narrows it: with no rule against the model the request is served.
    expect(await chat()).toBe(200)

    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
    // A rule committed now reaches the running data plane on the next bundle.
    const forbid = await fetch(`${control.base}/admin/api/admin/policy/abac`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: 'no-mock',
        effect: 'forbid',
        actions: ['chat:complete'],
        // The authorizer sees the resolved model id, not the address.
        when: { model: { prefix: 'mock' } },
      }),
    })
    expect(forbid.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 1)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 2)
    expect(await chat()).toBe(403)

    const removed = await fetch(`${control.base}/admin/api/admin/policy/abac/no-mock`, {
      method: 'DELETE',
      headers,
    })
    expect(removed.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 2)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 3)
    expect(await chat()).toBe(200)

    // Stop the control plane: the running data plane keeps the last verified
    // bundle rather than dropping every request.
    await closeControl()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await chat()).toBe(200)
    expect(gateway.bundleStatus()?.appliedVersion).toBe(3)
  })

  it('refuses to start with no cache and no reachable control plane', async () => {
    const directory = await workspace()
    const pins = {
      url: 'http://127.0.0.1:1/admin/gateway-bundle/stream',
      token: 'x',
      kid: 'config-bundle-dev',
      publicKey: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----',
    }
    const config: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      apiKeys: [entitledApiKey({ key: 'sk-gw-policy', tenant: 'acme', principalId: 'delegated' })],
    }, pins, {
      cachePath: join(directory, 'missing.bundle.json'),
      instanceId: 'policy-no-cache-plane',
    })
    // A first boot has no last-known-good. Starting anyway would be a gateway
    // that silently enforces no policy (AP8). The pin is unreadable too, but
    // the channel refusal is the fact a first boot must report.
    await expect(startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models }))
      .rejects.toMatchObject({ diagnostic: { stage: 'config' } })
  })
})
