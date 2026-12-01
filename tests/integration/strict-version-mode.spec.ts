// SPDX-License-Identifier: Apache-2.0
/**
 * Strict-version mode end to end (§4.11).
 *
 * Dev defaults to `off`, so an admin mutation auto-publishes one internal
 * version. Switching the mode on makes the next mutation stage a draft that
 * needs an explicit activate. The bundle envelope never disappears.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { RunningControlPlane } from '../../packages/cli/src/control.ts'
import { writeIntegrationRegistry } from './helpers/entitlement.ts'

const cleanup: Array<() => Promise<void>> = []
const ADMIN_TOKEN = 'strict-mode-admin'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function control(): Promise<{ running: RunningControlPlane; base: string; headers: Record<string, string> }> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-strict-mode-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  const running = await startControlPlane({
    config: {
      deployEnv: 'dev',
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      controlPlane: { host: '127.0.0.1', port: 0, adminToken: ADMIN_TOKEN },
    },
    configPath: join(directory, 'control.config.yaml'),
  })
  cleanup.push(() => running.dispose())
  return {
    running,
    base: running.base,
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
  }
}

async function issue(base: string, headers: Record<string, string>, name: string): Promise<void> {
  const response = await fetch(`${base}/admin/api/admin/keys`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name,
      virtualModels: ['grp_all'],
      operations: ['chat:complete'],
    }),
  })
  expect(response.status).toBe(200)
}

async function versions(base: string, headers: Record<string, string>): Promise<Array<{ version: number; state: string }>> {
  return await (await fetch(`${base}/admin/api/admin/bundle/versions`, { headers })).json() as Array<{ version: number; state: string }>
}

describe('strict-version mode', () => {
  it('auto-publishes in dev, then stages drafts after the console turns strict mode on', async () => {
    const { base, headers } = await control()
    await issue(base, headers, 'auto-published')

    const afterIssue = await versions(base, headers)
    // v1 is the dev auto-sign boot; the key mutation is v2 and already active.
    expect(afterIssue[0]).toMatchObject({ version: 2, state: 'active' })
    const keys = await (await fetch(`${base}/admin/api/admin/keys`, { headers })).json() as Array<{ name: string; state: string }>
    expect(keys.find(key => key.name === 'auto-published')?.state).toBe('active')

    const mode = await (await fetch(`${base}/admin/api/admin/bundle/mode`, { headers })).json() as {
      strictVersionMode: boolean
      source: string
    }
    expect(mode).toMatchObject({ strictVersionMode: false, source: 'default' })

    const toggled = await fetch(`${base}/admin/api/admin/bundle/mode`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ strictVersionMode: true }),
    })
    expect(toggled.status).toBe(200)
    expect(await toggled.json()).toMatchObject({ strictVersionMode: true, source: 'override' })

    await issue(base, headers, 'staged')
    const afterStrict = await versions(base, headers)
    expect(afterStrict[0]).toMatchObject({ version: 3, state: 'draft' })
    const stagedKeys = await (await fetch(`${base}/admin/api/admin/keys`, { headers })).json() as Array<{ name: string; state: string }>
    expect(stagedKeys.find(key => key.name === 'staged')?.state).toBe('drafted')
  })
})
