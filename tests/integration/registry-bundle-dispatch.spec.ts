// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The `modelRegistry` section in the data-plane composition (six-key design §3).
 *
 * Registry generations are unsigned authoring data; the `GatewayConfigBundle`
 * envelope is the only distributed signature. The data plane installs the
 * bundle's `modelRegistry` section before it serves, so the virtual model a key
 * is entitled through is live on the first request — there is no
 * `/admin/registry/stream` and no `RemoteRegistry` pin.
 */

const cleanup: Array<() => Promise<void>> = []
const API_KEY = 'sk-gw-registry-bundle'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-bundle-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

describe('the bundle modelRegistry installs in the data-plane composition', () => {
  it('installs the generation before serving and exposes it on readiness', async () => {
    const directory = await workspace()
    const adminToken = 'registry-bundle-admin'
    // The control plane seeds generation 1 from the one registry file, and the
    // bundle carries it as section 4.
    await writeIntegrationRegistry(directory, ['remote-chat'])
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'dev' },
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
      accessPolicy: { authority: 'control-db', org: 'dev' },
      apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'dev' })],
    }, bundlePinsOf(control, adminToken), {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'registry-bundle-plane',
    })
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1)

    const modelsResponse = await fetch(`${gateway.base}/v1/models`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    })
    expect(modelsResponse.status).toBe(200)
    // The list returns the addresses the key may call, expanded from the VM in
    // the generation the bundle installed: the VM itself, with the pinned form
    // of its pair as the alternate (v3 §4.1).
    expect(await modelsResponse.json()).toMatchObject({
      data: [{ id: 'grp_all', also_available_as: ['mock/remote-chat'] }],
    })
    // The bundle's modelRegistry is a present section, not an absent one.
    expect(gateway.bundleStatus()?.generation).toMatch(/^sha256:/)
    expect(gateway.bundleStatus()?.pendingSections).not.toContain('modelRegistry')

    const readiness = await (await fetch(`${gateway.base}/readyz`)).json() as {
      bundle?: { appliedVersion?: number; lastRejection?: unknown }
    }
    expect(readiness.bundle).toMatchObject({ appliedVersion: 1 })
    expect(readiness.bundle?.lastRejection).toBeUndefined()
  }, 20_000)
})
