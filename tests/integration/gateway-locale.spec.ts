// SPDX-License-Identifier: Apache-2.0
/**
 * Gateway-level timezone and currency, end to end.
 *
 * The composition root resolves one locale from the deployment config and
 * threads it through the settings API, the signed budget snapshot, the period
 * close, and the FOCUS export. The values here are deliberately non-default:
 * the host zone on this runner is Asia/Shanghai, so an `America/New_York`
 * assertion can only pass if the configured gateway timezone actually reaches
 * the call site — a host-zone or UTC default fails loudly.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { monthOf } from '@aifudogs/gateway-chargeback'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { ControlPlaneConfig } from '../../packages/cli/src/control.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { StartupError } from '../../packages/cli/src/diagnostics.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-locale-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

const ADMIN_TOKEN = 'locale-admin-token-xyz'
const GATEWAY_TIMEZONE = 'America/New_York'
const GATEWAY_CURRENCY = 'CNY'
const API_KEY = 'sk-gw-locale'

/** A control-plane deployment whose locale is intentionally not the default. */
function localeControlConfig(directory: string): CliConfig {
  return {
    dataDir: directory,
    timezone: GATEWAY_TIMEZONE,
    currency: GATEWAY_CURRENCY,
    // The close converts the ledger's USD rows into the reporting currency
    // with the rate the composition root resolved, not a host-zone default.
    pricing: { currency: GATEWAY_CURRENCY, exchange: { CNY: 6.7 }, asOf: '2026-11-27' },
    accessPolicy: { authority: 'control-db', org: 'acme' },
    controlPlane: {
      host: '127.0.0.1',
      port: 0,
      adminToken: ADMIN_TOKEN,
    } as ControlPlaneConfig,
  }
}

/** Wait for the asynchronous usage ship, with a hard deadline. */
async function waitForShippedUsage(url: string, headers: Record<string, string>): Promise<void> {
  const deadline = Date.now() + 5_000
  for (;;) {
    const response = await fetch(url, { headers })
    expect(response.status).toBe(200)
    const body = await response.json() as { count: number }
    if (body.count === 1) return
    if (Date.now() > deadline) throw new Error('the usage row was not shipped in time')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('gateway-level timezone and currency', () => {
  it('exposes the resolved locale in /admin/settings and still redacts secrets', async () => {
    const directory = await workspace()
    const control = await startControlPlane({
      config: localeControlConfig(directory),
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const response = await fetch(`${control.base}/admin/api/admin/settings`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(response.status).toBe(200)
    const raw = await response.text()
    // The settings screen reuses redactConfig; adding locale must not leak the
    // deployment secrets that were already hidden there.
    expect(raw).not.toContain(ADMIN_TOKEN)
    const settings = JSON.parse(raw) as {
      locale: { timezone: string; currency: string; currencySymbol: string }
      controlPlane: { adminToken?: string; signingSecret?: string }
    }
    expect(settings.locale).toEqual({
      timezone: 'America/New_York',
      currency: 'CNY',
      currencySymbol: '¥',
    })
    expect(settings.controlPlane.adminToken).toBe('[redacted]')
  })

  it('uses the gateway timezone for the signed snapshot and close, and stamps CNY on the statement and FOCUS CSV', async () => {
    const directory = await workspace()
    const control = await startControlPlane({
      config: localeControlConfig(directory),
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'developer' })],
      usageShip: {
        url: `${control.base}/admin/api`,
        token: ADMIN_TOKEN,
        batchSize: 10,
      },
    }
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
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chat.status).toBe(200)

    const headers = { authorization: `Bearer ${ADMIN_TOKEN}` }

    // No org-level timezone was set, so the signed snapshot must carry the
    // gateway fallback — not the host zone (Asia/Shanghai) and not UTC.
    const snapshotResponse = await fetch(`${control.base}/admin/api/admin/budgets/snapshot`, { headers })
    expect(snapshotResponse.status).toBe(200)
    const signed = await snapshotResponse.json() as {
      snapshot: { timezones: Record<string, string> }
      contentDigest: string
    }
    expect(signed.snapshot.timezones['acme']).toBe('America/New_York')
    expect(signed).not.toHaveProperty('signature')
    expect(signed.contentDigest).toMatch(/^[a-f0-9]{64}$/)

    await waitForShippedUsage(`${control.base}/admin/api/admin/usage`, headers)

    // The close partitions by the gateway timezone, so the period must be
    // derived from it too: on a UTC-first-of-month run America/New_York is
    // still in the previous month and a UTC period would close an empty one.
    const period = monthOf(new Date(), GATEWAY_TIMEZONE)
    // The close body names neither a timezone nor a currency: both must come
    // from the gateway configuration resolved at the composition root.
    const close = await fetch(`${control.base}/admin/api/admin/chargeback/close`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ period, policy: 'direct' }),
    })
    expect(close.status).toBe(200)
    const statement = await close.json() as {
      id: string
      timezone: string
      currency: string
      totals: { costMicros: number; requests: number }
    }
    expect(statement.timezone).toBe('America/New_York')
    expect(statement.currency).toBe('CNY')
    // 9,000 micro-USD settles at the configured 6.7 quote into 60,300
    // micro-CNY; the close freezes that rate in the statement.
    expect(statement.totals).toMatchObject({ costMicros: 60_300, requests: 1 })

    const focusResponse = await fetch(
      `${control.base}/admin/api/admin/chargeback/statements/${statement.id}/focus`,
      { headers },
    )
    expect(focusResponse.status).toBe(200)
    const focus = await focusResponse.json() as { csv: string }
    const [header, ...rows] = focus.csv.trimEnd().split('\n')
    const billingIndex = header.split(',').indexOf('BillingCurrency')
    expect(billingIndex).toBeGreaterThanOrEqual(0)
    expect(rows.length).toBeGreaterThan(0)
    // Both the currency label and the integer amounts were converted at the
    // rate frozen above; an unchanged USD label would name the wrong money.
    for (const row of rows) expect(row.split(',')[billingIndex]).toBe('CNY')
    expect(focus.csv).toContain('0.060300')
  })

  it('refuses an invalid timezone or currency loudly at startControlPlane', async () => {
    const directory = await workspace()
    const configPath = join(directory, 'control.json')

    async function expectStartupFailure(config: CliConfig, causeFragment: string): Promise<void> {
      let running: Awaited<ReturnType<typeof startControlPlane>> | undefined
      let caught: unknown
      try {
        running = await startControlPlane({ config, configPath })
      } catch (error) {
        caught = error
      } finally {
        // If the guard regresses and the start succeeds, do not leak a listener.
        await running?.dispose()
      }
      expect(caught).toBeInstanceOf(StartupError)
      const error = caught as StartupError
      expect(error.diagnostic.stage).toBe('config')
      expect(error.diagnostic.cause).toContain(causeFragment)
    }

    await expectStartupFailure(
      { ...localeControlConfig(directory), timezone: 'Not/AZone' },
      'IANA',
    )
    await expectStartupFailure(
      { ...localeControlConfig(directory), currency: 'EUR' as CliConfig['currency'] },
      'USD',
    )
  })
})
