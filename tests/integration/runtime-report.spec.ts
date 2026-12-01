// SPDX-License-Identifier: Apache-2.0
/**
 * The runtime-report rename: the data plane's facts have one authoritative
 * write route, and the retired catalog write route refuses loudly (AP8).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { writeIntegrationRegistry } from './helpers/entitlement.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('POST /admin/api/admin/runtime-report', () => {
  it('stores a catalog snapshot and retires POST /admin/catalog with 410', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-runtime-report-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const control = await startControlPlane({
      config: {
        host: '127.0.0.1',
        dataDir: directory,
        controlPlane: {
          host: '127.0.0.1', port: 0, org: 'default',
          adminToken: 'report-admin', signingSecret: 'report-hmac',
        },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    const headers = { authorization: 'Bearer report-admin', 'content-type': 'application/json' }
    const report = {
      generatedAt: new Date(0).toISOString(),
      models: [], providers: [], plugins: [], guardrails: [], guardrailRules: [], telemetry: null,
      rateCard: { version: 'runtime-1', validFrom: new Date(0).toISOString(), skus: {} },
    }
    const posted = await fetch(`${control.base}/admin/api/admin/runtime-report`, {
      method: 'POST', headers, body: JSON.stringify(report),
    })
    expect(posted.status).toBe(200)

    const read = await fetch(`${control.base}/admin/api/admin/catalog`, {
      headers: { authorization: 'Bearer report-admin' },
    })
    expect(read.status).toBe(200)
    const snapshot = await read.json() as { readonly rateCard?: { readonly version?: string } }
    expect(snapshot.rateCard?.version).toBe('runtime-1')

    const retired = await fetch(`${control.base}/admin/api/admin/catalog`, {
      method: 'POST', headers, body: JSON.stringify(report),
    })
    expect(retired.status).toBe(410)
  })
})
