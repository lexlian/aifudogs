// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { monthOf } from '@aifudogs/gateway-chargeback'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import type { ControlPlaneConfig } from '../../packages/cli/src/control.ts'
import { eventually } from './helpers/eventually.ts'

/**
 * Usage shipping and the chargeback close, end to end (D39).
 *
 * A live data plane ships each settled row to a live control plane; the close
 * reads what was shipped, persists an immutable statement, and renders FOCUS
 * CSV, XLSX, and PDF.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-chargeback-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

describe('usage shipping and the chargeback close (D39)', () => {
  it('ships a row, closes the period, and renders FOCUS, XLSX, and PDF', async () => {
    const directory = await workspace()
    const adminToken = 'chargeback-admin'
    const controlConfig: CliConfig = {
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken,
      } as ControlPlaneConfig,
    }
    const control = await startControlPlane({
      config: controlConfig,
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: 'sk-gw-chargeback', tenant: 'acme', principalId: 'developer', })],
      usageShip: {
        url: `${control.base}/admin/api`,
        token: adminToken,
        batchSize: 10,
      },
    }
    // D69: the model is a registry fact, injected rather than configured.
    const models: ModelDescriptor[] = [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
      // The mock reports 3 input and 6 output tokens: 9 × $1/1K = 9,000 micros.
      pricing: { inputPer1k: 1, outputPer1k: 1 },
    }]
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    cleanup.push(() => gateway.dispose())

    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-chargeback' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chat.status).toBe(200)

    const headers = { authorization: `Bearer ${adminToken}` }
    // The data plane reports its effective catalog at startup (D41).
    const catalogUrl = `${control.base}/admin/api/admin/catalog`
    await eventually(async () => (await fetch(catalogUrl, { headers })).ok)
    const catalog = await (await fetch(catalogUrl, { headers })).json() as { models: Array<{ id: string }> }
    expect(catalog.models[0]?.id).toBe('mock-chat')

    const session = await (await fetch(`${control.base}/admin/api/admin/session`, { headers })).json() as {
      subject: { principalId: string }
      capabilities: string[]
    }
    expect(session.capabilities).toEqual(['*'])

    const usageUrl = `${control.base}/admin/api/admin/usage`
    await eventually(async () => {
      const response = await fetch(usageUrl, { headers })
      const body = await response.json() as { count: number }
      return body.count === 1
    })

    const period = monthOf(new Date(), 'UTC')
    const close = await fetch(`${control.base}/admin/api/admin/chargeback/close`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ period, policy: 'direct' }),
    })
    expect(close.status).toBe(200)
    const statement = await close.json() as {
      id: string
      lines: Array<{ path: string; costMicros: number }>
      totals: { costMicros: number; requests: number }
    }
    // The mock reports 3 input and 6 output tokens at $1/M each: 9,000 micros.
    expect(statement.totals).toMatchObject({ costMicros: 9_000, requests: 1 })
    expect(statement.lines[0]).toMatchObject({ path: 'acme', costMicros: 9_000 })

    const base = `${control.base}/admin/api/admin/chargeback/statements/${statement.id}`
    const focus = await (await fetch(`${base}/focus`, { headers })).json() as { csv: string }
    expect(focus.csv.split('\n')[0]).toContain('AllocatedMethodID')
    expect(focus.csv).toContain('0.009000')

    const xlsx = await (await fetch(`${base}/xlsx`, { headers })).json() as { base64: string; filename: string }
    expect(xlsx.filename).toBe(`chargeback-${period}.xlsx`)
    expect(Buffer.from(xlsx.base64, 'base64').subarray(0, 2).toString()).toBe('PK')

    const pdf = await (await fetch(`${base}/pdf`, { headers })).json() as { base64: string }
    expect(Buffer.from(pdf.base64, 'base64').subarray(0, 4).toString()).toBe('%PDF')
  })

  it('refuses a usage row for another organization', async () => {
    const directory = await workspace()
    const adminToken = 'chargeback-admin'
    const control = await startControlPlane({
      config: {
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: { host: '127.0.0.1', port: 0, adminToken },
      },
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const response = await fetch(`${control.base}/admin/api/admin/usage`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        records: [{
          requestId: 'req-x',
          tenant: 'globex',
          model: 'mock-chat',
          usage: { inputTokens: 1, outputTokens: 1 },
          estimated: false,
          outcome: 'completed',
          aborted: false,
          terminatedByGuardrail: false,
          startedAt: '2026-11-11T00:00:00.000Z',
          completedAt: '2026-11-11T00:00:01.000Z',
          durationMs: 1,
        }],
      }),
    })
    expect(response.status).toBe(400)
  })
})
