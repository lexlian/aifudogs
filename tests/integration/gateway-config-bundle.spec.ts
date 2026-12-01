// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { eventuallyBundleStatus } from './helpers/bundle.ts'
import { eventually } from './helpers/eventually.ts'

/**
 * The one signed `GatewayConfigBundle`, end to end: dev auto-sign seeds v1, a
 * data plane installs it, rollback publishes a new forward version, and a
 * `deploymentConfig` change is staged as pending instead of hot-applied.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-bundle-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

interface StatusResponse {
  readonly controlPlane?: {
    readonly gatewayConfigBundle?: {
      readonly appliedVersion?: number
      readonly pendingSections?: readonly string[]
      readonly generation?: string
    }
  }
}

type BundleStatus = NonNullable<NonNullable<StatusResponse['controlPlane']>['gatewayConfigBundle']>

async function bundleStatus(base: string): Promise<BundleStatus | undefined> {
  const response = await fetch(`${base}/admin/api/status`)
  expect(response.status).toBe(200)
  const body = await response.json() as StatusResponse
  return body.controlPlane?.gatewayConfigBundle
}

/**
 * The control plane's view of the bundle install, read from its status route.
 *
 * The route answers `501` until the data plane's runtime report has landed (and
 * `404` while the route is not mounted). During a poll those mean "not yet",
 * not a test failure, so `tolerant` maps them to `undefined`; a direct read
 * still asserts the route answered `200`.
 */
async function controlBundleStatus(
  base: string,
  token: string,
  options: { readonly tolerant?: boolean } = {},
): Promise<NonNullable<StatusResponse['controlPlane']>['gatewayConfigBundle']> {
  const response = await fetch(`${base}/admin/api/status`, { headers: { authorization: `Bearer ${token}` } })
  if (options.tolerant === true && (response.status === 501 || response.status === 404)) return undefined
  expect(response.status).toBe(200)
  const body = await response.json() as StatusResponse
  return body.controlPlane?.gatewayConfigBundle
}

describe('GatewayConfigBundle distribution', () => {
  it('auto-signs in dev, installs on the data plane, rolls back forward and stages a restart', async () => {
    const directory = await workspace()
    const adminToken = 'bundle-admin'
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        host: '127.0.0.1',
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          adminToken,
        },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    expect(control.configBundleVersion).toBe(1)
    expect(control.configBundlePublicKey).toContain('BEGIN PUBLIC KEY')
    expect(control.configBundleKid).toBe('gateway-config-dev')

    const kid = control.configBundleKid ?? 'gateway-config-dev'
    const config: CliConfig = {
      deployEnv: 'dev',
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      instanceId: 'integration-data-plane-1',
      apiKeys: [entitledApiKey({ key: 'sk-gw-bundle', tenant: 'acme', principalId: 'operator' })],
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
    // `runServe` injects the catalog target from the embedded control plane;
    // this test starts the gateway directly, so pass the same seam explicitly.
    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      catalogTarget: { url: `${control.base}/admin/api`, token: adminToken },
    })
    cleanup.push(() => gateway.dispose())

    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 1)
    expect((await bundleStatus(gateway.base))?.generation).toMatch(/^sha256:/)

    // The browser loads the console from the control plane; its status panel
    // must see the same install fact through the control-plane route, shipped
    // in the data plane's runtime report rather than fetched cross-origin.
    await eventually(
      async () => (await controlBundleStatus(control.base, adminToken, { tolerant: true }))?.appliedVersion === 1,
      { timeoutMs: 10_000 },
    )
    const controlStatus = await controlBundleStatus(control.base, adminToken)
    expect(controlStatus?.appliedVersion).toBe(1)
    expect(controlStatus?.generation)
      .toBe((await bundleStatus(gateway.base))?.generation)

    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
    const signed = await fetch(`${control.base}/admin/api/admin/bundle`, { headers })
    expect(signed.status).toBe(200)
    const envelope = await signed.json() as { readonly version: number; readonly signature: string }
    expect(envelope.version).toBe(1)
    expect(envelope.signature).toMatch(/^ed25519:/)

    // The console reads the legacy envelope fields from the projection. A bare
    // config map made `policy.data.version` undefined and crashed Overview.
    const policy = await fetch(`${control.base}/admin/api/admin/policy/bundle`, { headers })
    expect(policy.status).toBe(200)
    const summary = await policy.json() as {
      readonly version: number
      readonly generation: string
      readonly compiledAt?: string
      readonly config?: Record<string, unknown>
    }
    expect(summary.version).toBeGreaterThanOrEqual(1)
    expect(summary.generation).toMatch(/^sha256:/)
    expect(summary.config).toBeDefined()

    // Rollback publishes an older document as a NEW forward version.
    const rollback = await fetch(`${control.base}/admin/api/admin/bundle/versions/1/rollback`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedActive: 1, reason: 'integration rollback', actor: 'operator' }),
    })
    expect(rollback.status).toBe(200)
    await eventuallyBundleStatus(() => bundleStatus(gateway.base), status => status.appliedVersion === 2)

    // A deploymentConfig change is staged: visible as pending, never hot-applied.
    const draft = await fetch(`${control.base}/admin/api/admin/bundle/drafts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        document: { cache: { exposePlanHeader: false } },
        actor: 'operator',
      }),
    })
    expect(draft.status).toBe(200)
    const created = await draft.json() as { readonly version: number }
    const validated = await fetch(`${control.base}/admin/api/admin/bundle/versions/${created.version}/validate`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    expect(validated.status).toBe(200)
    const activated = await fetch(`${control.base}/admin/api/admin/bundle/versions/${created.version}/activate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ expectedActive: 2, reason: 'stage a restart', actor: 'operator' }),
    })
    expect(activated.status).toBe(200)
    await eventuallyBundleStatus(
      () => bundleStatus(gateway.base),
      status => status.pendingSections?.includes('deploymentConfig') === true,
    )

    const ready = await fetch(`${gateway.base}/readyz`)
    expect(ready.status).toBe(200)
  })
})
