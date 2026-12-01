// SPDX-License-Identifier: Apache-2.0
/**
 * L4 system journey: the Settings screen must report the control plane, not
 * invent values (plan §11, §15). Every deployment readout is compared with
 * `GET /admin/settings`; the config copy is checked for redaction; the UI
 * language survives a reload; and the session/capability panel is checked
 * against the session oracle the shell itself reads.
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import { admin } from '../harness/session.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
const CLIPBOARD = '__e2eClipboard'

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let settingsBody: Record<string, unknown>

type Json = Record<string, unknown>

function objectOf(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function arrayOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

async function scenario(name: string, run: () => Promise<string>): Promise<void> {
  let passed = false
  let detail = ''
  try {
    detail = await run()
    passed = true
  } catch (error) {
    await captureFailure(browser, name)
    detail = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    await appendCase(name, passed, detail)
  }
}

/** Read the rendered `<dl>` panels as one term → value map. */
async function definitions(driver: BrowserDriver): Promise<Record<string, string>> {
  return await driver.evaluate<Record<string, string>>(`(() => {
    const out = {}
    for (const list of document.querySelectorAll('dl.dl')) {
      const terms = [...list.querySelectorAll('dt')]
      const values = [...list.querySelectorAll('dd')]
      for (let index = 0; index < terms.length; index++) {
        out[(terms[index].textContent || '').trim()] = (values[index]?.textContent || '').trim()
      }
    }
    return out
  })()`)
}

/** The same label rule the Settings screen uses for the tokenizer row. */
function tokenizerLabel(value: unknown): string {
  const tokenizer = objectOf(value)
  const mode = text(tokenizer['mode']) || 'heuristic'
  if (mode === 'local') return `local (${text(objectOf(tokenizer['local'])['encoding']) || 'o200k_base'})`
  if (mode === 'provider') return `provider (${text(objectOf(tokenizer['provider'])['model']) || 'count API'})`
  return 'heuristic (built-in)'
}

/** Walk the copied config: every secret-shaped key must carry the redaction marker. */
function assertRedacted(value: unknown, secrets: readonly string[], path = '$'): number {
  let redacted = 0
  if (typeof value === 'string') {
    for (const secret of secrets) {
      expect(value.includes(secret), `${path} leaked a credential`).toBe(false)
    }
    expect(value.includes('sk-'), `${path} leaked a key`).toBe(false)
    return 0
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => { redacted += assertRedacted(entry, secrets, `${path}[${String(index)}]`) })
    return redacted
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Json)) {
      if (/apikey|api_key|secret|password|token|consolekey/i.test(key) && typeof child === 'string') {
        expect(child, `${path}.${key} must be redacted`).toBe('[redacted]')
        redacted++
      } else {
        redacted += assertRedacted(child, secrets, `${path}.${key}`)
      }
    }
  }
  return redacted
}

describe.skipIf(!enabled)('console E2E — settings', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
    const response = await admin(stack, '/admin/settings', { session: seed.admin })
    expect(response.status).toBe(200)
    settingsBody = objectOf(response.body)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('reports deployment values from GET /admin/settings without fabricated dashes', async () => {
    await scenario('settings:deployment', async () => {
      await browser!.gotoScreen('settings')
      await browser!.waitForText('Deployment')
      const rows = await definitions(browser!)
      const control = objectOf(settingsBody['controlPlane'])
      const strict = objectOf(settingsBody['strictVersionMode'])
      const session = await admin(stack!, '/admin/session', { session: seed!.admin })
      expect(session.status).toBe(200)

      if (text(settingsBody['version']).length > 0) {
        expect(rows['Version'], 'the shipped version is shown, not a dash').toBe(text(settingsBody['version']))
      }
      expect(rows['Deploy environment']).toBe(text(settingsBody['deployEnv']))
      expect(rows['Host']).toBe(text(settingsBody['host']))
      expect(rows['Port']).toBe(String(settingsBody['port'] ?? ''))
      expect(rows['Organization']).toBe(text(control['org']) || text(objectOf(objectOf(session.body)['scope'])['orgId']))
      expect(rows['Control database']).toBe(text(control['database']))
      expect(rows['Data directory']).toBe(text(settingsBody['dataDir']))
      expect(rows['Pricing version'], 'the pricing-version readout is retired; the bundle version is in the top bar').toBeUndefined()
      expect(rows['Tokenizer']).toBe(tokenizerLabel(settingsBody['tokenizer']))
      if ('strictVersionMode' in settingsBody) {
        expect(rows['Strict version mode']).toBe(
          `${strict['strictVersionMode'] === true ? 'on' : 'off'} (${text(strict['source'])})`,
        )
      }
      for (const key of ['Deploy environment', 'Host', 'Port', 'Organization', 'Control database', 'Data directory']) {
        expect(rows[key], `${key} is a real readout, not a fabricated dash`).not.toBe('—')
      }
      return `deployEnv=${rows['Deploy environment']}, host=${rows['Host']}, port=${rows['Port']}, version=${rows['Version']}`
    })
  })

  it('copies a fully redacted config - no credential reaches the browser', async () => {
    await scenario('settings:redacted-copy', async () => {
      await browser!.gotoScreen('settings')
      await browser!.waitForText('JSON config')
      // Install the clipboard probe on the live page: a navigation would reset
      // the override before Copy is pressed.
      await browser!.evaluate(`(() => {
        window[${JSON.stringify(CLIPBOARD)}] = ''
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: value => { window[${JSON.stringify(CLIPBOARD)}] = value; return Promise.resolve() } },
        })
        return true
      })()`)
      await browser!.clickButton('Copy')
      await browser!.waitForText('Configuration copied')
      const copied = await browser!.evaluate<string>(`window[${JSON.stringify(CLIPBOARD)}] ?? ''`)
      expect(copied.length, 'Copy wrote the rendered config').toBeGreaterThan(0)
      const parsed: unknown = JSON.parse(copied)
      expect(parsed, 'the copied config equals GET /admin/settings').toEqual(settingsBody)
      const redacted = assertRedacted(parsed, [stack!.adminToken, 'e2e-signing', 'e2e-scim'])
      expect(redacted, 'the shipped config carried credentials to redact').toBeGreaterThan(0)
      expect((await browser!.bodyText()).includes(stack!.adminToken), 'the DOM holds no admin token').toBe(false)
      return `${redacted} redacted field(s), copy ${copied.length} bytes`
    })
  })

  it('switches UI language and keeps it across a reload', async () => {
    await scenario('settings:locale', async () => {
      await browser!.gotoScreen('settings')
      await browser!.waitForText('Localization')
      await browser!.select('select', 'zh')
      await browser!.waitForText('部署')
      expect(await browser!.evaluate<string>('window.localStorage.getItem("afd.uiLocale")')).toBe('zh')

      await browser!.navigate(`${stack!.base}/console/settings`)
      await browser!.waitForText('部署')
      const persisted = await browser!.evaluate<string>('document.querySelector("select")?.value ?? ""')
      expect(persisted, 'the saved locale is applied before the first render').toBe('zh')
      // Restore English so the later panels are read with stable locator text.
      await browser!.select('select', 'en')
      await browser!.waitForText('Deployment')
      return 'zh persisted in afd.uiLocale across reload'
    })
  })

  it('shows the session oracle and the capability list', async () => {
    await scenario('settings:session', async () => {
      const response = await admin(stack!, '/admin/session', { session: seed!.admin })
      expect(response.status).toBe(200)
      const body = objectOf(response.body)
      const subject = objectOf(body['subject'])
      const roles = arrayOf(body['roles']).map(entry => text(entry))
      const capabilities = arrayOf(body['capabilities']).map(entry => text(entry))

      await browser!.gotoScreen('settings')
      await browser!.waitForText('Session')
      const rows = await definitions(browser!)
      expect(rows['Subject']).toBe(text(subject['principalId']))
      expect(rows['Principal type']).toBe(text(subject['principalType']).replace('_', ' '))
      expect(rows['Roles']).toBe(roles.length > 0 ? roles.join(', ') : 'bootstrap admin')
      expect(rows['Effective scope']).not.toBe('—')
      for (const capability of capabilities) {
        expect(rows['Capabilities'], `capability ${capability} is shown`).toContain(capability)
      }
      return `subject=${rows['Subject']}, roles=${rows['Roles']}, capabilities=${rows['Capabilities']}`
    })
  })

  it('reports no uncaught browser exceptions', async () => {
    await scenario('settings:browser:exceptions', async () => {
      const failures = browser!.exceptions()
      expect(failures).toEqual([])
      return 'none'
    })
  })
})
