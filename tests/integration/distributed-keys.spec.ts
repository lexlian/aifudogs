// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { activateLatestDraft, bundlePinsOf, eventuallyBundleStatus, withBundleChannel } from './helpers/bundle.ts'
import { writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * Distributed keys, end to end (D40; six-key design §3).
 *
 * A key issued through the control-plane admin API is delivered to a running
 * data plane inside the signed `accessPolicy` section of the
 * `GatewayConfigBundle`. It authenticates a request with no local identity file
 * or dev key; a revoke takes effect on the next request after the activated
 * generation installs. There is no `/admin/policy/stream` and no HMAC channel.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/**
 * A workspace whose registry declares `mock-chat` and the virtual model the
 * issued key is entitled through. Both the control plane (which validates a
 * key against its catalogue) and the data plane read this one file.
 */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-keys-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

describe('distributed key management (D40)', () => {
  it('issues a key over the admin API and the data plane accepts it, then revokes it', async () => {
    const directory = await workspace()
    const adminToken = 'keys-admin'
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
    cleanup.push(() => control.dispose())

    const headers = { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }
    const config: CliConfig = withBundleChannel({
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
    }, bundlePinsOf(control, adminToken), {
      cachePath: join(directory, 'gateway-config.bundle.json'),
      instanceId: 'distributed-keys-plane',
    })
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 1, { timeoutMs: 10_000 })

    const chat = async (authorization?: string): Promise<number> => (await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authorization !== undefined ? { authorization } : {}),
      },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })).status

    // No credential at all is still a 401: there is no anonymous mode.
    expect(await chat()).toBe(401)

    // Fail-closed first: a key with no model entitlement is illegal (Q22/Q26),
    // so the store refuses it rather than minting a credential that can reach
    // nothing.
    const empty = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'unentitled', principalId: 'admin', roles: [] }),
    })
    expect(empty.status).toBe(400)
    await expect(empty.json()).resolves.toMatchObject({ error: { code: 'invalid_request' } })

    const issued = await fetch(`${control.base}/admin/api/admin/keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'distributed',
        principalId: 'admin',
        // The data plane's authority is the entitlement: the virtual model is
        // what grants `mock/mock-chat`, and the operation is what the request
        // does.
        virtualModels: ['grp_all'],
        operations: ['chat:complete'],
      }),
    })
    expect(issued.status).toBe(200)
    const key = await issued.json() as { plaintext: string; record: { id: string } }

    // The issuance staged a draft; activation is the operator step that makes
    // it an installable generation.
    await activateLatestDraft(control.base, adminToken, 1)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 2, { timeoutMs: 10_000 })
    expect(await chat(`Bearer ${key.plaintext}`)).toBe(200)

    const revoked = await fetch(`${control.base}/admin/api/admin/keys/${key.record.id}/revoke`, {
      method: 'POST',
      headers,
    })
    expect(revoked.status).toBe(200)
    await activateLatestDraft(control.base, adminToken, 2)
    await eventuallyBundleStatus(async () => gateway.bundleStatus(), status => status.appliedVersion === 3, { timeoutMs: 10_000 })
    expect(await chat(`Bearer ${key.plaintext}`)).toBe(401)
  })
})
