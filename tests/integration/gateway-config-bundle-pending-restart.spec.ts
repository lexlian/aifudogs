// SPDX-License-Identifier: Apache-2.0
/**
 * A `deploymentConfig` change is staged, reported as pending, and applied on
 * the next restart — never hot-applied, and never reported as applied early.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { RunningGateway } from '../../packages/cli/src/serve.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { STAGED_DEPLOYMENT_CONFIG } from '../../packages/cli/src/serve.ts'
import { eventually } from './helpers/eventually.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function status(base: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/admin/api/status`)
  expect(response.status).toBe(200)
  const body = await response.json() as { readonly controlPlane?: Record<string, unknown> }
  return (body.controlPlane?.['gatewayConfigBundle'] ?? {}) as Record<string, unknown>
}

describe('deploymentConfig restart staging', () => {
  it('reports a pending restart and clears it after the staged file is applied', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-restart-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const adminToken = 'restart-admin'
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        host: '127.0.0.1',
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: {
          host: '127.0.0.1', port: 0,
          adminToken,
        },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    const kid = control.configBundleKid ?? 'gateway-config-dev'
    const config: CliConfig = {
      deployEnv: 'dev',
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      instanceId: 'restart-instance',
      apiKeys: [entitledApiKey({ key: 'sk-gw-restart', tenant: 'acme', principalId: 'operator' })],
      controlPlane: {
        config: {
          kid,
          publicKeys: { [kid]: control.configBundlePublicKey ?? '' },
        },
      },
      gatewayBundle: {
        url: `${control.base}/admin/gateway-bundle/stream`,
        token: adminToken,
        cachePath: join(directory, 'gateway-config.bundle.json'),
      },
    }
    const configPath = join(directory, 'gateway.config.yaml')
    const gateway: RunningGateway = await startGateway({ config, configPath })
    cleanup.push(() => gateway.dispose())
    await eventually(async () => (await status(gateway.base))['appliedVersion'] === 1, { timeoutMs: 6_000 })
    // The bootstrap document is what this process merged, and v1 carries the
    // same managed projection: a restart would change nothing, so nothing is
    // pending.
    expect((await status(gateway.base))['pendingSections']).toEqual([])

    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
    const draftResponse = await fetch(`${control.base}/admin/api/admin/bundle/drafts`, {
      method: 'POST', headers,
      body: JSON.stringify({ document: { cache: { exposePlanHeader: false } } }),
    })
    expect(draftResponse.status).toBe(200)
    const draft = await draftResponse.json() as { readonly version: number }
    await fetch(`${control.base}/admin/api/admin/bundle/versions/${draft.version}/validate`, {
      method: 'POST', headers, body: '{}',
    })
    const activate = await fetch(`${control.base}/admin/api/admin/bundle/versions/${draft.version}/activate`, {
      method: 'POST', headers,
      body: JSON.stringify({ expectedActive: 1, reason: 'stage a restart', actor: 'operator' }),
    })
    expect(activate.status).toBe(200)

    // Wait for the new generation AND its pending marker together: v1 already
    // carries a deploymentConfig, so a pending-only predicate can pass before
    // the v2 stream event has been installed.
    await eventually(async () => {
      const snapshot = await status(gateway.base)
      const pending = snapshot['pendingSections'] as string[] | undefined
      return snapshot['appliedVersion'] === 2 && pending?.includes('deploymentConfig') === true
    }, { timeoutMs: 6_000 })
    const staged = JSON.parse(await readFile(join(directory, STAGED_DEPLOYMENT_CONFIG), 'utf8')) as Record<string, unknown>
    expect(staged['cache']).toMatchObject({ exposePlanHeader: false })
    // The pending marker is the proof the staged fact is not live yet; the
    // restart below is what applies it.
    expect(gateway.bundleStatus()?.pendingSections).toContain('deploymentConfig')
    const ready = await fetch(`${gateway.base}/readyz`)
    expect(ready.status).toBe(200)

    await gateway.dispose()
    const restarted = await startGateway({ config, configPath })
    cleanup.push(() => restarted.dispose())
    await eventually(async () => (await status(restarted.base))['appliedVersion'] === 2, { timeoutMs: 6_000 })
    expect((await status(restarted.base))['pendingSections']).toEqual([])
    expect(restarted.bundleStatus()?.pendingSections).toEqual([])
  })
})
