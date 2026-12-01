// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — API keys (§11 `keys`, §15.1 key:issue/rotate/revoke).
 *
 * Issue, rotate and revoke are driven through the rendered dialogs; the admin
 * API and the data plane are the independent witnesses. The plaintext is held
 * in memory only, never written to the evidence file.
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { E2EConfig } from '../harness/config.ts'
import { ALL_SCREENS } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { AdminResponse, AdminSession } from '../harness/session.ts'
import { admin, bootstrapAdmin } from '../harness/session.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import type { TrafficResult } from '../harness/traffic.ts'
import { sendChat } from '../harness/traffic.ts'
import type { CaseResult } from '../harness/report.ts'
import { appendCase, writeReport } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
const cases: CaseResult[] = []

type Row = Record<string, unknown>

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let session!: AdminSession
let issuedId = ''
let plaintext = ''
let rotatedPlaintext = ''

function rowsOf(value: unknown): Row[] {
  return Array.isArray(value)
    ? value.filter((row): row is Row => row !== null && typeof row === 'object')
    : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
}

function brief(value: unknown): string {
  try {
    return JSON.stringify(value)?.slice(0, 900) ?? String(value)
  } catch {
    return String(value).slice(0, 900)
  }
}

function apiOf(response: AdminResponse): string {
  return `HTTP ${response.status} ${brief(response.body)}`
}

function trafficOf(result: TrafficResult): string {
  return `HTTP ${result.status} ${brief(result.body)}`
}

async function until<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined)
    if (last !== undefined) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${String(last)})`)
}

async function clickDom(page: BrowserDriver, selector: string, contains?: string): Promise<void> {
  const needle = contains === undefined ? 'true' : `(candidate.textContent ?? '').includes(${JSON.stringify(contains)})`
  await until(async () => await page.evaluate<boolean>(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(candidate => ${needle})
    if (node === undefined) return false
    node.click()
    return true
  })()`) || undefined, `the control ${selector}${contains === undefined ? '' : ` "${contains}"`}`)
}

async function clickInDialog(page: BrowserDriver, label: string): Promise<void> {
  await clickDom(page, 'dialog[open] button', label)
}

async function waitDialog(page: BrowserDriver, title: string): Promise<void> {
  await until(async () => await page.evaluate<boolean>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    return dialog !== null && (dialog.textContent ?? '').includes(${JSON.stringify(title)})
  })()`) || undefined, `the dialog "${title}"`)
}

async function dialogClosing(page: BrowserDriver): Promise<void> {
  await until(async () => await page.evaluate<boolean>("document.querySelector('dialog[open]') === null")
    || undefined, 'the dialog to close')
}

async function checkBox(page: BrowserDriver, ariaLabel: string): Promise<void> {
  await until(async () => await page.evaluate<boolean>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    const box = dialog?.querySelector(${JSON.stringify(`input[type=checkbox][aria-label="${ariaLabel}"]`)})
    if (box === undefined || box === null || box.checked) return false
    box.click()
    return true
  })()`) || undefined, `the checkbox "${ariaLabel}"`)
}

/** Tick a checkbox through its visible label (the "All" operation has no aria-label). */
async function checkLabeledBox(page: BrowserDriver, label: string): Promise<void> {
  await until(async () => await page.evaluate<boolean>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    const wrapper = [...(dialog?.querySelectorAll('label') ?? [])]
      .find(candidate => (candidate.textContent ?? '').includes(${JSON.stringify(label)}))
    const box = wrapper?.querySelector('input[type=checkbox]')
    if (box === undefined || box === null || box.checked) return false
    box.click()
    return true
  })()`) || undefined, `the labelled checkbox "${label}"`)
}

async function keyRows(): Promise<Row[]> {
  const response = await admin(stack!, '/admin/keys', { session })
  expect(response.status, `admin keys: ${apiOf(response)}`).toBe(200)
  return rowsOf(response.body)
}

async function rowNamed(name: string): Promise<Row> {
  const row = (await keyRows()).find(entry => text(entry['name']) === name)
  expect(row, `no key row named ${name}`).toBeDefined()
  return row!
}

async function chatModel(key: string): Promise<string> {
  const response = await fetch(`${stack!.gateway}/v1/models`, {
    headers: { authorization: `Bearer ${key}` },
  })
  if (response.ok) {
    const body = await response.json() as { data?: readonly { id?: string }[] }
    const id = body.data?.[0]?.id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return config.upstream.model
}

async function chat(key: string, prompt: string): Promise<TrafficResult> {
  return await sendChat(stack!, key, {
    model: await chatModel(key),
    prompt,
    maxTokens: 32,
  })
}

async function openDetails(page: BrowserDriver, name: string): Promise<void> {
  await page.gotoScreen('keys')
  await page.waitForText('API Keys')
  await page.fill('#keySearch', name)
  await page.clickButton('Search')
  await page.waitForText(name)
  await clickDom(page, 'tr', name)
  await waitDialog(page, name)
}

async function viewerToken(userName: string): Promise<string> {
  const created = await admin(stack!, '/admin/users', {
    method: 'POST',
    session,
    body: { userName, capability: 'viewer', displayName: userName },
  })
  expect(created.status, `provision viewer: ${apiOf(created)}`).toBe(200)
  const token = text((created.body as Row | undefined)?.['token'])
  expect(token, `no one-time token: ${apiOf(created)}`).not.toHaveLength(0)
  return token
}

function secretOf(page: BrowserDriver): Promise<string | null> {
  return page.evaluate<string | null>("document.querySelector('#secretText')?.textContent ?? null")
}

async function scenario(name: string, run: () => Promise<string>): Promise<void> {
  try {
    const detail = await run()
    cases.push({ name, passed: true, detail })
    await appendCase(name, true, detail)
  } catch (error) {
    await captureFailure(browser, name)
    const detail = error instanceof Error ? error.message : String(error)
    cases.push({ name, passed: false, detail })
    await appendCase(name, false, detail)
    throw error
  }
}

describe.skipIf(!enabled)('console E2E — keys', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env.AIFUDOGS_E2E_CONFIG!, 'utf8')) as E2EConfig
    expect(ALL_SCREENS).toContain('keys')
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    session = await bootstrapAdmin(stack)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
      await writeReport(cases)
    }
  }, 60_000)

  it('issues a key: plaintext once, API row, live entitlement and no re-readable secret', async () => {
    await scenario('keys:issue-once', async () => {
      await browser!.gotoScreen('keys')
      await browser!.waitForText('Issue key')
      const before = await keyRows()

      await browser!.clickButton('Issue key')
      await waitDialog(browser!, 'Issue a key')
      await browser!.fill('#kName', 'e2e-ui-key')
      await browser!.fill('#kPrincipal', 'e2e-ui-principal')
      await browser!.select('#kEnv', 'test')
      await checkBox(browser!, 'grp_chat')
      await checkLabeledBox(browser!, 'All')
      await browser!.waitForText('callable pairs:')
      const draft = await browser!.evaluate<string>("document.querySelector('dialog[open]')?.textContent ?? ''")
      expect(draft, `effective entitlement was empty: ${draft.slice(0, 600)}`).toContain('grp_chat')
      await clickInDialog(browser!, 'Issue key')
      await waitDialog(browser!, 'Key issued')
      const shown = await secretOf(browser!)
      expect(shown, 'the issue dialog did not reveal a plaintext').toMatch(/^sk-gw-/)
      plaintext = shown!
      await clickInDialog(browser!, 'I have copied it')
      await dialogClosing(browser!)

      const rows = await keyRows()
      expect(rows.length).toBe(before.length + 1)
      const row = await rowNamed('e2e-ui-key')
      issuedId = text(row['id'])
      expect(issuedId.length).toBeGreaterThan(0)
      expect(brief(rows), 'the plaintext leaked into the admin API').not.toContain(plaintext)
      const chatResult = await chat(plaintext, 'E2E keys: reply with ready.')
      expect(chatResult.status, `the issued key was not admitted: ${trafficOf(chatResult)}`).toBe(200)

      // A later GET, and the DOM after closing the transient dialog, must not
      // contain the secret again (§15 security).
      const later = await keyRows()
      expect(brief(later)).not.toContain(plaintext)
      const dom = await browser!.bodyText()
      expect(dom).not.toContain(plaintext)
      return `issued ${issuedId} (secret ${plaintext.slice(0, 12)}… len ${plaintext.length}); list ${before.length}->${rows.length}; chat ${trafficOf(chatResult)}; no plaintext in GET/DOM`
    })
  }, 150_000)

  it('rotates with an overlap: old and new secrets both verify, then the record has one id', async () => {
    await scenario('keys:rotate-overlap', async () => {
      expect(issuedId, 'the issue case did not run').not.toHaveLength(0)
      await openDetails(browser!, 'e2e-ui-key')
      await clickInDialog(browser!, 'Rotate')
      await waitDialog(browser!, 'Rotate key')
      await browser!.select('#overlapMs', '3600000')
      await clickInDialog(browser!, 'Rotate')
      await waitDialog(browser!, 'Key rotated')
      const shown = await secretOf(browser!)
      expect(shown, 'the rotate dialog did not reveal a plaintext').toMatch(/^sk-gw-/)
      rotatedPlaintext = shown!
      expect(rotatedPlaintext).not.toBe(plaintext)
      await clickInDialog(browser!, 'I have copied it')
      await dialogClosing(browser!)

      const row = await rowNamed('e2e-ui-key')
      expect(text(row['id'])).toBe(issuedId)
      expect(text(row['disabled'])).toBe('false')
      const oldChat = await chat(plaintext, 'E2E overlap: old secret.')
      const newChat = await chat(rotatedPlaintext, 'E2E overlap: new secret.')
      expect(oldChat.status, `the predecessor stopped during the overlap: ${trafficOf(oldChat)}`).toBe(200)
      expect(newChat.status, trafficOf(newChat)).toBe(200)
      return `rotation kept ${issuedId}; overlap 1h; old ${trafficOf(oldChat)}; new ${trafficOf(newChat)}; row ${apiOf({ status: 200, body: row, headers: new Headers() })}`
    })
  }, 150_000)

  it('revokes by the typed key id: named UI, 401 data plane, disabled API row', async () => {
    await scenario('keys:revoke-typed-id', async () => {
      expect(issuedId, 'the issue case did not run').not.toHaveLength(0)
      await openDetails(browser!, 'e2e-ui-key')
      await clickInDialog(browser!, 'Revoke')
      await waitDialog(browser!, 'Revoke key')
      await browser!.fill('#confirmKeyId', issuedId)
      await clickInDialog(browser!, 'Revoke')
      await browser!.waitForText('Key revoked')
      await dialogClosing(browser!)

      const row = await rowNamed('e2e-ui-key')
      expect(text(row['disabled']), `the key was not disabled: ${brief(row)}`).toBe('true')
      const oldChat = await chat(plaintext, 'E2E revoke: predecessor.')
      const newChat = await chat(rotatedPlaintext, 'E2E revoke: rotated secret.')
      expect(oldChat.status, `revoked predecessor was admitted: ${trafficOf(oldChat)}`).toBe(401)
      expect(newChat.status, `revoked successor was admitted: ${trafficOf(newChat)}`).toBe(401)
      return `typed ${issuedId}; row disabled=true; old ${trafficOf(oldChat)}; new ${trafficOf(newChat)}`
    })
  }, 150_000)

  it('filters, sorts and opens details with a resolved effective entitlement', async () => {
    await scenario('keys:filters-sort-detail', async () => {
      await browser!.gotoScreen('keys')
      await browser!.waitForText('key-narrow')
      await browser!.fill('#keySearch', 'key-narrow')
      await browser!.clickButton('Search')
      await browser!.waitForText('key-narrow')
      const filtered = await browser!.evaluate<number>("document.querySelectorAll('table.tbl tbody tr').length")
      expect(filtered, `the name filter kept ${filtered} rows`).toBe(1)
      await clickDom(browser!, 'button[aria-label="Remove filter Search: key-narrow"]')

      await browser!.select('#keyStatus', 'all')
      await browser!.waitForText('e2e-ui-key')
      const all = await browser!.evaluate<number>("document.querySelectorAll('table.tbl tbody tr').length")
      expect(all).toBeGreaterThan(1)

      await clickDom(browser!, 'button[aria-label="Sort by Name (descending)"]')
      const first = await browser!.evaluate<string>(`
        document.querySelector('table.tbl tbody tr td:nth-child(2)')?.textContent?.trim() ?? ''
      `)
      const expected = (await keyRows())
        .map(row => text(row['name']))
        .sort((left, right) => right.localeCompare(left, undefined, { sensitivity: 'base' }))[0]
      expect(first, `sort by name descending put "${first}" first, expected "${String(expected)}"`).toBe(String(expected))

      await clickDom(browser!, 'tr', 'key-narrow')
      await waitDialog(browser!, 'key-narrow')
      const drawer = await browser!.evaluate<string>("document.querySelector('dialog[open]')?.textContent ?? ''")
      expect(drawer).toContain('Effective pairs')
      expect(drawer).toContain('chat:complete')
      expect(drawer, `narrow key failed closed: ${drawer.slice(0, 600)}`).not.toContain('fails closed')
      await clickInDialog(browser!, 'Close')
      return `search kept 1 row; status=all showed ${all} rows; descending first="${first}"; detail resolved effective pairs`
    })
  }, 150_000)

  it('enforces key:issue / key:rotate / key:revoke on the server and in the UI', async () => {
    await scenario('keys:capability-gates', async () => {
      const token = await viewerToken('e2e-keys-viewer')
      const before = await keyRows()
      const deniedIssue = await admin(stack!, '/admin/keys', {
        method: 'POST',
        token,
        body: {
          name: 'e2e-viewer-key', environment: 'test', operations: ['All'],
          models: [await chatModel(seed!.keys['key-all']!)],
        },
      })
      const deniedRotate = await admin(stack!, '/admin/keys/' + encodeURIComponent(issuedId) + '/rotate', {
        method: 'POST',
        token,
        body: { overlapMs: 3_600_000 },
      })
      const deniedUpdate = await admin(stack!, '/admin/keys/' + encodeURIComponent(issuedId), {
        method: 'PATCH', token, body: { name: 'e2e-viewer-renamed' },
      })
      const deniedRevoke = await admin(stack!, '/admin/keys/' + encodeURIComponent(issuedId) + '/revoke', {
        method: 'POST', token,
      })
      expect(deniedIssue.status, `viewer issue: ${apiOf(deniedIssue)}`).toBe(403)
      expect(deniedRotate.status, `viewer rotate: ${apiOf(deniedRotate)}`).toBe(403)
      expect(deniedUpdate.status, `viewer update: ${apiOf(deniedUpdate)}`).toBe(403)
      expect(deniedRevoke.status, `viewer revoke: ${apiOf(deniedRevoke)}`).toBe(403)
      expect((await keyRows()).length).toBe(before.length)

      const viewer = await launchBrowser(config, stack!.base)
      try {
        await viewer.signIn(await viewerToken('e2e-keys-viewer-ui'))
        await viewer.gotoScreen('keys')
        await viewer.waitForText('Issue key')
        const issueDisabled = await viewer.evaluate<boolean | null>(`
          [...document.querySelectorAll('button')]
            .find(node => node.getClientRects().length > 0 && (node.textContent ?? '').includes('Issue key'))?.disabled ?? null
        `)
        expect(issueDisabled, 'the viewer UI offered Issue key').toBe(true)
        await clickDom(viewer, 'tr', 'key-narrow')
        await waitDialog(viewer, 'key-narrow')
        const actions = await viewer.evaluate<Record<string, boolean>>(`(() => {
          const result = {}
          for (const node of document.querySelectorAll('dialog[open] button')) {
            const label = (node.textContent ?? '').trim()
            if (label === 'Rotate' || label === 'Revoke') result[label] = node.disabled
          }
          return result
        })()`)
        expect(actions, `viewer key actions: ${brief(actions)}`).toEqual({ Rotate: true, Revoke: true })
      } finally {
        await viewer.close()
      }
      return `viewer issue ${apiOf(deniedIssue)}, update ${apiOf(deniedUpdate)}, revoke ${apiOf(deniedRevoke)}; rows unchanged (${before.length}); UI actions disabled`
    })
  }, 150_000)
})
