// SPDX-License-Identifier: Apache-2.0
/**
 * The Change credential screen (System group), owned by the console credential
 * feature. This suite never submits a new credential: changing the bootstrap
 * admin's own login would break every later spec in the run.
 */
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import type { E2EConfig } from '../harness/config.ts'
import { appendCase } from '../harness/report.ts'
import { startStack } from '../harness/stack.ts'
import type { Stack } from '../harness/stack.ts'
import { admin } from '../harness/session.ts'
import { chromePath } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let config: E2EConfig

async function check(name: string, body: () => Promise<void>): Promise<void> {
  try {
    await body()
    await appendCase(name, true, 'passed')
  } catch (error) {
    await captureFailure(browser, name)
    await appendCase(name, false, error instanceof Error ? error.message : String(error))
    throw error
  }
}

describe.skipIf(!enabled)('console E2E — change credential', () => {
  beforeAll(async () => {
    const path = process.env['AIFUDOGS_E2E_CONFIG']
    config = JSON.parse(readFileSync(path!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    await browser.signIn(stack.adminToken)
  }, 180_000)

  afterAll(async () => {
    try { await browser?.close() } finally { await stack?.dispose() }
  }, 60_000)

  it('renders the credential state and the guarded change form', async () => {
    await check('credential:screen', async () => {
      await browser!.gotoScreen('credential')
      const heading = await browser!.evaluate<string>('document.querySelector("h1")?.textContent?.trim() ?? ""')
      expect(heading).toBe('Change credential')
      const text = await browser!.bodyText()
      expect(text).toContain('Your credential')
      expect(text).toContain('Change credential')
      expect(text).toContain('This is the console sign-in credential')

      const state = await admin(stack!, '/admin/credential', { session: undefined, token: stack!.adminToken })
      expect(state.status, `GET credential: ${JSON.stringify(state.body)}`).toBe(200)
      const save = await browser!.evaluate<boolean>(`(() => {
        const submit = [...document.querySelectorAll('form button[type="submit"]')][0]
        return submit instanceof HTMLButtonElement && submit.disabled
      })()`)
      expect(save, 'an empty form cannot change the credential').toBe(true)
    })
  }, 120_000)
})
