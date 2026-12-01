// SPDX-License-Identifier: Apache-2.0
/**
 * Console E2E — System / gateway bundle config (plan §11, §12 journey 9, §13).
 *
 * Flips strict version mode, authors a draft from a managed document, validates,
 * approves, activates it, clones it, rolls back and finally publishes with the
 * mode off. The admin version history and the data plane's reported applied
 * version are the independent witnesses (a console toast alone proves nothing).
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromePath, until } from '../../helpers/cdp.ts'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { admin } from '../harness/session.ts'
import { sendChat } from '../harness/traffic.ts'
import { appendCase } from '../harness/report.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
const MANAGED_DOC = JSON.stringify({ guardrail: { mode: 'monitor' } })

let config!: E2EConfig
let stack!: Stack
let browser!: BrowserDriver
let seed!: SeedResult
let baselineActive = 0
let activatedVersion = 0
let rollbackVersion = 0
let directModel = ''
let observed = ''

function safe(read: () => string): string {
  try {
    return read()
  } catch (error) {
    return `observation failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function recordCase(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run()
    await appendCase(name, true, safe(() => observed))
  } catch (error) {
    await captureFailure(browser, name)
    await appendCase(name, false, `${safe(() => observed)}\n${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    throw error
  }
}

async function get(path: string): Promise<any> {
  const response = await admin(stack, path, { session: seed.admin })
  expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(200)
  return response.body
}

async function versions(): Promise<any[]> {
  const body = await get('/admin/bundle/versions')
  return Array.isArray(body) ? body : []
}

async function appliedVersion(): Promise<number | undefined> {
  // The status snapshot lives at /admin/api/status, not under /admin/api/admin/*.
  const response = await admin(stack, `${stack.controlApi}/status`, { session: seed.admin })
  expect(response.status, `status: ${JSON.stringify(response.body)}`).toBe(200)
  const value = Number(response.body?.controlPlane?.gatewayConfigBundle?.appliedVersion ?? 0)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

async function clickInDialog(text: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return false
    const button = [...dialog.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(text)})
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the dialog button "${text}"`)
}

/** The composer's Validate/Activate buttons come after the history rows in DOM order. */
async function clickLastButton(text: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const buttons = [...document.querySelectorAll('button')].filter(entry =>
      entry.closest('dialog') === null && (entry.textContent ?? '').trim() === ${JSON.stringify(text)})
    const button = buttons.at(-1)
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the composer button "${text}"`)
}

/** Click an action in the history row whose first cell is exactly a version number. */
async function clickRowAction(version: number, action: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const row = [...document.querySelectorAll('tr')].find(entry => {
      const cell = entry.querySelector('td')
      return cell !== null && (cell.textContent ?? '').trim() === ${JSON.stringify(String(version))}
    })
    if (row === undefined) return false
    const button = [...row.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(action)})
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the ${action} action for version ${String(version)}`)
}

async function toggleSwitch(next: boolean): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const input = document.querySelector('input[role="switch"]')
    if (input === null || input.disabled || input.checked === ${next ? 'true' : 'false'}) return false
    input.click()
    return true
  })()`) ? true : undefined, `the strict-version switch to ${String(next)}`)
  await until(async () => {
    const body = await admin(stack, '/admin/bundle/mode', { session: seed.admin }).then(response => response.body)
    return body?.strictVersionMode === next ? true : undefined
  }, `strictVersionMode=${String(next)}`)
}

describe.skipIf(!enabled)('console E2E — gateway bundle config', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
    baselineActive = Number((await get('/admin/bundle'))?.version ?? 0)
    if (baselineActive === 0) {
      baselineActive = Math.max(0, ...(await versions()).map(row => Number(row.version) || 0))
    }
    const catalog = await get('/admin/catalog')
    const first = Array.isArray(catalog?.models) ? catalog.models[0] : undefined
    directModel = `${first?.targets?.[0]?.provider ?? 'e2e'}/${String(first?.id ?? 'chat')}`
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('switches strict version mode on', async () => {
    await recordCase('bundle:strict-mode-on', async () => {
      await browser.gotoScreen('gateway-bundle-config')
      await browser.waitForText('Current bundles')
      await toggleSwitch(true)
      await browser.waitForText('Draft composer')
      const checked = await browser.evaluate<boolean>('document.querySelector("input[role=switch]")?.checked === true')
      const mode = await get('/admin/bundle/mode')
      observed = JSON.stringify({ checked, mode })
      expect(checked).toBe(true)
      expect(mode.strictVersionMode).toBe(true)
    })
  }, 120_000)

  it('drafts from a document, validates, approves, inspects and activates', async () => {
    await recordCase('bundle:draft-validate-approve-activate', async () => {
      await browser.gotoScreen('gateway-bundle-config')
      await browser.waitForText('Draft composer')
      await browser.fill('#bundleManagedDocument', MANAGED_DOC)
      const before = (await versions()).length
      await browser.clickButton('Create draft')
      await browser.waitForText('Draft created')
      const draft = await until(async () => {
        const rows = await versions()
        const row = rows.filter(entry => entry.state === 'draft').sort((a, b) => b.version - a.version)[0]
        return row !== undefined ? row : undefined
      }, 'the new draft version')
      expect((await versions()).length, 'a draft row was appended').toBeGreaterThan(before)

      await clickLastButton('Validate')
      await browser.waitForText('The draft validates')
      await browser.clickButton('Approve')
      await browser.waitForText('Approval recorded')
      const approvals = await get(`/admin/bundle/versions/${String(draft.version)}/approvals`)
      expect(Array.isArray(approvals) && approvals.length > 0, 'the approval is recorded server-side').toBe(true)

      await clickRowAction(Number(draft.version), 'Inspect')
      await until(async () => await browser.evaluate<boolean>(`document.querySelector('dialog[open]') !== null`) ? true : undefined,
        'the version inspect dialog')
      await browser.waitForText(`Bundle version ${String(draft.version)}`)
      await clickInDialog('Close')

      await browser.fill('#bundleActivationReason', 'e2e reviewed activation')
      await clickLastButton('Activate')
      await browser.waitForText('Bundle activated')
      const active = await until(async () => {
        const applied = await appliedVersion()
        return applied === Number(draft.version) ? applied : undefined
      }, 'the data plane to report the activated version')
      activatedVersion = Number(active)
      const row = (await versions()).find(entry => Number(entry.version) === activatedVersion)
      observed = JSON.stringify({ draft: draft.version, approvals, applied: active, row })
      expect(row?.state).toBe('active')
      expect(activatedVersion).toBeGreaterThan(baselineActive)
    })
  }, 180_000)

  it('clones a version and rolls back, with the data plane following', async () => {
    await recordCase('bundle:clone-rollback', async () => {
      expect(activatedVersion, 'a version was activated first').toBeGreaterThan(0)
      await browser.gotoScreen('gateway-bundle-config')
      await browser.waitForText('Draft composer')
      await browser.fill('input[aria-label="Clone version"]', String(activatedVersion))
      await browser.clickButton('Clone version')
      await browser.waitForText('Draft created')
      const clone = await until(async () => {
        const row = (await versions()).filter(entry => entry.state === 'draft').sort((a, b) => b.version - a.version)[0]
        return row?.derivedFrom === activatedVersion ? row : undefined
      }, 'the clone of the activated version')

      await clickRowAction(baselineActive, 'Roll back')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#bundleRollbackReason"))') ? true : undefined,
        'the roll back dialog')
      await browser.fill('#bundleRollbackReason', 'e2e rollback to baseline')
      await clickInDialog('Roll back')
      const rolled = await until(async () => {
        const applied = await appliedVersion()
        if (applied === undefined || applied <= activatedVersion) return undefined
        const row = (await versions()).find(entry => Number(entry.version) === applied)
        return row?.derivedFrom === baselineActive ? applied : undefined
      }, 'the data plane to report the rollback version')
      rollbackVersion = Number(rolled)

      // The data plane stays usable after the rollback.
      const reply = await sendChat(stack, seed.keys['key-all'] ?? Object.values(seed.keys)[0]!, {
        model: directModel,
        prompt: `E2E bundle rollback ${Date.now()}`,
        maxTokens: 32,
      })
      observed = JSON.stringify({
        clone,
        baselineActive,
        activatedVersion,
        rollbackVersion,
        reply: reply.status,
        versions: (await versions()).map(entry => [entry.version, entry.state, entry.derivedFrom]),
      })
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
    })
  }, 180_000)

  it('publishes now with strict version mode off', async () => {
    await recordCase('bundle:publish-now', async () => {
      await browser.gotoScreen('gateway-bundle-config')
      await browser.waitForText('Current bundles')
      await toggleSwitch(false)
      await browser.waitForText('Publish a managed document')
      await browser.fill('#bundleManagedDocument', MANAGED_DOC)
      const before = (await versions()).length
      await browser.clickButton('Publish now')
      await browser.waitForText('Bundle published')
      const published = await until(async () => {
        const applied = await appliedVersion()
        if (applied === undefined || applied <= rollbackVersion) return undefined
        return applied
      }, 'the auto-published version to become active')
      const rows = await versions()
      observed = JSON.stringify({ before, after: rows.length, applied: published, row: rows.find(entry => Number(entry.version) === published) })
      expect(rows.length, 'publish-now appended a version').toBeGreaterThan(before)
      expect(rows.find(entry => Number(entry.version) === published)?.state).toBe('active')
    })
  }, 180_000)
})
