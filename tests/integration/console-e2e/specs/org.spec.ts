// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Organization (§11 `org`, §15.1 `org:write`).
 *
 * The action under test always happens in the rendered console; the admin API
 * is used to arrange the baseline and to assert the surviving row. Every case
 * reports through `appendCase` and rethrows, so a red gate is a real failure
 * rather than a skipped smoke check.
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

/** Click a rendered control; no synthetic state change, no fixed sleep. */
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

async function checkExactBox(page: BrowserDriver, label: string): Promise<void> {
  await until(async () => await page.evaluate<boolean>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    if (dialog === null) return false
    const wrapper = [...dialog.querySelectorAll('label')]
      .find(candidate => ((candidate.textContent ?? '').trim()) === ${JSON.stringify(label)})
    const box = wrapper?.querySelector('input[type=checkbox]')
    if (box === undefined || box === null || box.checked) return false
    box.click()
    return true
  })()`) || undefined, `the checkbox "${label}"`)
}

/** Expand one tree node through its twisty; idempotent when already open. */
async function expandTree(page: BrowserDriver, name: string): Promise<void> {
  await until(async () => await page.evaluate<boolean>(`(() => {
    if (document.querySelector('button[aria-label="Collapse ${name}"]') !== null) return true
    const twisty = document.querySelector('button[aria-label="Expand ${name}"]')
    if (twisty === null) return false
    twisty.click()
    return true
  })()`) || undefined, `the expanded node ${name}`)
}

/** Pick a unit by its visible tree label (the actual `<button>` handles it). */
async function pickTreeNode(page: BrowserDriver, name: string): Promise<void> {
  await clickDom(page, 'button.org-tree__label', name)
}

/** Search the org combobox and pick the matching option (scoped: the shell has its own combobox). */
async function searchAndPick(page: BrowserDriver, name: string): Promise<void> {
  await page.fill('.org-search input[role="combobox"]', name)
  await page.waitForText('Matching org units')
  await until(async () => await page.evaluate<boolean>(`
    [...document.querySelectorAll('[role="option"]')].some(node => (node.textContent ?? '').includes(${JSON.stringify(name)}))
  `) || undefined, `the search option ${name}`)
  await clickDom(page, '[role="option"]', name)
}

async function selectedUuid(page: BrowserDriver): Promise<string> {
  return await until(async () => await page.evaluate<string | null>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    if (dialog !== null) return null
    const terms = [...document.querySelectorAll('dt')]
    const term = terms.find(node => (node.textContent ?? '').trim() === 'UUID')
    const value = term?.nextElementSibling?.textContent?.trim() ?? ''
    return value.length > 0 ? value : null
  })()`) || undefined, 'the selected unit UUID')
}

async function orgRows(): Promise<Row[]> {
  const response = await admin(stack!, '/admin/org/units', { session })
  expect(response.status, `admin org units: ${apiOf(response)}`).toBe(200)
  return rowsOf(response.body).filter(row => text(row['name']).startsWith('e2e-'))
}

async function kindRows(): Promise<Row[]> {
  const response = await admin(stack!, '/admin/org/kinds', { session })
  expect(response.status, `admin org kinds: ${apiOf(response)}`).toBe(200)
  return rowsOf(response.body)
}

/** Mint a viewer session through the real provisioning route (arrange only). */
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

describe.skipIf(!enabled)('console E2E — org', () => {
  beforeAll(async () => {
    // The runner writes the resolved, secret-free config to this path.
    config = JSON.parse(readFileSync(process.env.AIFUDOGS_E2E_CONFIG!, 'utf8')) as E2EConfig
    expect(ALL_SCREENS).toContain('org')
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

  it('shows the seeded tree, searches a unit and reveals its scope', async () => {
    await scenario('org:tree-search-reveal', async () => {
      await browser!.gotoScreen('org')
      await browser!.waitForText('All org units')
      const before = await orgRows()
      const department = seed!.units.find(unit => unit.name === 'e2e-department')
      const team = seed!.units.find(unit => unit.name === 'e2e-team')
      expect(department, `seeded department: ${brief(seed!.units)}`).toBeDefined()
      expect(team, `seeded team: ${brief(seed!.units)}`).toBeDefined()

      await expandTree(browser!, 'acme')
      await browser!.waitForText('e2e-department')
      await expandTree(browser!, 'e2e-department')
      await browser!.waitForText('e2e-team')
      await pickTreeNode(browser!, 'e2e-team')
      const uuid = await selectedUuid(browser!)
      expect(uuid, `the detail panel did not show the team UUID: ${await browser!.bodyText()}`).toBe(team!.id)

      await searchAndPick(browser!, 'e2e-team')
      await until(async () => await selectedUuid(browser!) === team!.id || undefined, 'the revealed team detail')
      const rows = await orgRows()
      expect(rows.map(row => text(row['id']))).toEqual(before.map(row => text(row['id'])))
      return `tree/search/reveal: team ${team!.id}; API rows unchanged (${rows.length}): ${brief(rows)}`
    })
  }, 90_000)

  it('creates a unit and a child through the dialogs and asserts both API rows', async () => {
    await scenario('org:create-unit-and-child', async () => {
      await browser!.gotoScreen('org')
      await browser!.waitForText('All org units')
      const before = await orgRows()
      const department = seed!.units.find(unit => unit.name === 'e2e-department')!
      await expandTree(browser!, 'acme')
      await browser!.waitForText('e2e-department')
      await pickTreeNode(browser!, 'e2e-department')
      await until(async () => await selectedUuid(browser!) === department.id || undefined, 'the department detail')

      for (const name of ['e2e-org-child', 'e2e-org-grandchild']) {
        await clickDom(browser!, 'button', 'New child')
        await waitDialog(browser!, 'New org unit child')
        await browser!.fill('#unitName', name)
        await clickInDialog(browser!, 'Create unit')
        await browser!.waitForText('Unit created')
        await dialogClosing(browser!)
      }

      const rows = await orgRows()
      const parent = rows.find(row => text(row['name']) === 'e2e-org-child')
      const child = rows.find(row => text(row['name']) === 'e2e-org-grandchild')
      expect(parent, `the child row is missing: ${apiOf({ status: 200, body: rows, headers: new Headers() })}`).toBeDefined()
      expect(child, `the grandchild row is missing: ${brief(rows)}`).toBeDefined()
      expect(text(parent!['parentId'])).toBe(department.id)
      expect(text(child!['parentId'])).toBe(text(parent!['id']))
      expect(rows.length).toBe(before.length + 2)
      return `created ${text(parent!['id'])} under ${department.id} and ${text(child!['id'])} under it; rows: ${brief(rows)}`
    })
  }, 120_000)

  it('renames and deletes a leaf but refuses deleting a parent that still has children', async () => {
    await scenario('org:rename-delete-and-delete-guard', async () => {
      await browser!.gotoScreen('org')
      await browser!.waitForText('All org units')
      const rowsBefore = await orgRows()
      const parent = rowsBefore.find(row => text(row['name']) === 'e2e-org-child')
      const child = rowsBefore.find(row => text(row['name']) === 'e2e-org-grandchild')
      expect(parent, `no child from the previous case: ${brief(rowsBefore)}`).toBeDefined()
      expect(child, `no grandchild from the previous case: ${brief(rowsBefore)}`).toBeDefined()

      // The guard runs first: a named refusal, and the row must survive it.
      await expandTree(browser!, 'acme')
      await browser!.waitForText('e2e-department')
      await expandTree(browser!, 'e2e-department')
      await browser!.waitForText('e2e-org-child')
      await pickTreeNode(browser!, 'e2e-org-child')
      await until(async () => await selectedUuid(browser!) === text(parent!['id']) || undefined, 'the parent detail')
      await clickDom(browser!, 'button', 'Delete')
      await waitDialog(browser!, 'Delete e2e-org-child')
      await browser!.fill('#deleteUnitName', 'e2e-org-child')
      await clickInDialog(browser!, 'Delete')
      await browser!.waitForText('cannot be deleted')
      const guarded = await orgRows()
      expect(guarded.some(row => text(row['id']) === text(parent!['id'])),
        `the guarded parent vanished: ${brief(guarded)}`).toBe(true)

      // A refused mutation leaves the confirmation dialog open with its toast.
      await clickInDialog(browser!, 'Cancel')
      await dialogClosing(browser!)
      await searchAndPick(browser!, 'e2e-org-grandchild')
      await until(async () => await selectedUuid(browser!) === text(child!['id']) || undefined, 'the leaf detail')
      await clickDom(browser!, 'button', 'Edit')
      await waitDialog(browser!, 'Edit e2e-org-grandchild')
      await browser!.fill('#unitNewName', 'e2e-org-renamed')
      await clickInDialog(browser!, 'Save')
      await browser!.waitForText('Unit renamed')
      await dialogClosing(browser!)

      const renamed = (await orgRows()).find(row => text(row['id']) === text(child!['id']))
      expect(text(renamed?.['name']), `rename did not land: ${brief(renamed)}`).toBe('e2e-org-renamed')

      for (const name of ['e2e-org-renamed', 'e2e-org-child']) {
        if (name === 'e2e-org-renamed') {
          await searchAndPick(browser!, name)
        } else {
          await expandTree(browser!, 'acme')
          await expandTree(browser!, 'e2e-department')
          await pickTreeNode(browser!, name)
        }
        await clickDom(browser!, 'button', 'Delete')
        await waitDialog(browser!, `Delete ${name}`)
        await browser!.fill('#deleteUnitName', name)
        await clickInDialog(browser!, 'Delete')
        await browser!.waitForText('Unit deleted')
        await dialogClosing(browser!)
      }
      const after = await orgRows()
      expect(after.some(row => text(row['id']) === text(child!['id']) || text(row['id']) === text(parent!['id'])),
        `the deleted rows survived: ${brief(after)}`).toBe(false)
      return `guard refused ${text(parent!['id'])}; renamed ${text(child!['id'])}; both deletions survived; rows: ${brief(after)}`
    })
  }, 150_000)

  it('creates, details, updates and deletes an org unit type', async () => {
    await scenario('org:kind-crud', async () => {
      await browser!.gotoScreen('org')
      await browser!.waitForText('Org Unit')
      await clickDom(browser!, 'button[role="tab"]', 'Org Unit Type')
      await browser!.waitForText('Define org unit type')
      const before = await kindRows()

      await clickDom(browser!, 'button', 'Define org unit type')
      await waitDialog(browser!, 'Define an org unit type')
      await browser!.fill('#kindName', 'e2e_squad')
      await browser!.fill('#kindSegment', 'e2e_squad')
      await checkExactBox(browser!, 'department')
      await clickInDialog(browser!, 'Define org unit type')
      await browser!.waitForText('Org unit type defined')
      await dialogClosing(browser!)

      const created = (await kindRows()).find(row => text(row['kind']) === 'e2e_squad')
      expect(created, `the kind row is missing: ${brief(await kindRows())}`).toBeDefined()
      expect(text((created as Row)['segment'])).toBe('e2e_squad')
      expect(brief((created as Row)['allowedParents'])).toContain('department')

      await clickDom(browser!, 'tr[aria-label="Open details for the e2e_squad org unit type"]')
      await waitDialog(browser!, 'Org Unit Type — e2e_squad')
      const drawer = await browser!.evaluate<string>("document.querySelector('dialog[open]')?.textContent ?? ''")
      expect(drawer).toContain('e2e_squad')
      expect(drawer).toContain('department')
      await clickInDialog(browser!, 'Close')

      // the Edit action opens the same form pre-filled, with the kind name
      // immutable, and saves through PATCH /admin/org/kinds/:kind. The control
      // must be found in the rendered UI — no synthetic state change.
      await clickDom(browser!, 'button[aria-label="Edit e2e_squad"]')
      await waitDialog(browser!, 'Edit org unit type — e2e_squad')
      const prefill = await browser!.evaluate<{ readonly: boolean; segment: string }>(`(() => {
        const field = document.querySelector('dialog[open] #kindName')
        const segment = document.querySelector('dialog[open] #kindSegment')
        return { readonly: field?.readOnly === true, segment: segment?.value ?? '' }
      })()`)
      expect(prefill.readonly, 'the kind name must be read-only while editing').toBe(true)
      expect(prefill.segment, 'the edit form was not pre-filled').toBe('e2e_squad')
      await browser!.fill('#kindSegment', 'e2e_squad_v2')
      await clickInDialog(browser!, 'Save')
      await browser!.waitForText('Org unit type updated')
      await dialogClosing(browser!)
      // The save refreshes the matrix: the new segment is on screen without a
      // manual reload, not just in the API row read below.
      await browser!.waitForText('e2e_squad_v2')

      const updated = (await kindRows()).find(row => text(row['kind']) === 'e2e_squad')
      expect(text(updated?.['segment']), `the kind segment was not updated: ${brief(await kindRows())}`).toBe('e2e_squad_v2')
      expect(brief(updated?.['allowedParents']), 'the edit reset the parent matrix').toContain('department')
      // The tree still resolves after the save: a segment is a registry fact,
      // not a broken materialized path.
      await clickDom(browser!, 'button[role="tab"]', 'Org Unit')
      await browser!.waitForText('All org units')
      await browser!.waitForText('acme')
      await clickDom(browser!, 'button[role="tab"]', 'Org Unit Type')
      await browser!.waitForText('Define org unit type')

      await clickDom(browser!, 'button[aria-label="Delete e2e_squad"]')
      await browser!.waitForText('Org unit type deleted')
      const after = await kindRows()
      expect(after.some(row => text(row['kind']) === 'e2e_squad'), `the kind survived deletion: ${brief(after)}`).toBe(false)
      expect(after.length).toBe(before.length)
      return `kind created, detailed, pre-filled edit saved segment e2e_squad_v2, tree still resolved, deleted; before=${before.length} after=${after.length}`
    })
  }, 120_000)

  it('gates org writes on org:write in the browser and on the server', async () => {
    await scenario('org:capability-org-write', async () => {
      const token = await viewerToken('e2e-org-viewer')
      const before = await orgRows()
      const denied = await admin(stack!, '/admin/org/units', {
        method: 'POST',
        token,
        body: { parentId: seed!.units[0]!.id, kind: 'department', name: 'e2e-viewer-write' },
      })
      expect(denied.status, `viewer write: ${apiOf(denied)}`).toBe(403)
      const after = await orgRows()
      expect(after.length, `a viewer write created a row: ${brief(after)}`).toBe(before.length)

      // A second viewer browser proves the UI gate on a real signed-in session.
      const viewer = await launchBrowser(config, stack!.base)
      try {
        await viewer.signIn(token)
        await viewer.gotoScreen('org')
        await viewer.waitForText('All org units')
        await viewer.waitForText('acme')
        await expandTree(viewer, 'acme')
        await viewer.waitForText('e2e-department')
        await pickTreeNode(viewer, 'e2e-department')
        await viewer.waitForText('needs org:write')
        const controls = await viewer.evaluate<string[]>(`
          [...document.querySelectorAll('button')]
            .filter(node => node.getClientRects().length > 0)
            .filter(node => /New child|New unit|Define org unit type/.test(node.textContent ?? ''))
            .map(node => (node.textContent ?? '').trim())
        `)
        expect(controls, `viewer ${brief(controls)}`).toEqual([])
        const badge = await viewer.evaluate<boolean>(`
          (document.body.textContent ?? '').includes('needs org:write')
        `)
        expect(badge, 'the viewer session saw no named org:write state').toBe(true)
      } finally {
        await viewer.close()
      }
      return `viewer POST ${apiOf(denied)}; rows ${before.length} -> ${after.length}; UI write controls: none`
    })
  }, 150_000)
})
