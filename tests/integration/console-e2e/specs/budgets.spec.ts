// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Budgets (§11 `budgets`, §12 journey 3, §15.1 budget:write).
 *
 * Every write is performed in the rendered console. The admin API asserts the
 * surviving row; `sendChat` is the independent data-plane witness. The tag
 * delete control reaches the shipped DELETE route and names a live reference;
 * the shipped `budget_exceeded` refusal is HTTP 402 (the plan says 429).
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
let tagId = ''
// Row buttons name their target, never its raw id (Budgets.tsx `targetName`).
const TAG_NAME = 'e2e-ui-tag'
let keyPlaintext = ''
let pricedModel = ''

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

/** A write toast: legacy deployments say "created", dev auto-publishes say "published". */
async function waitSuccess(page: BrowserDriver, subject: string): Promise<void> {
  await until(async () => {
    const body = await page.bodyText()
    return new RegExp(`${subject} (published|created|staged|updated|deleted|removed)`).test(body) ? true : undefined
  }, `the ${subject} write toast`)
}

async function fieldSelector(page: BrowserDriver, labelText: string): Promise<string> {
  return await until(async () => await page.evaluate<string | null>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    if (dialog === null) return null
    const label = [...dialog.querySelectorAll('label')]
      .find(candidate => (candidate.textContent ?? '').includes(${JSON.stringify(labelText)}))
    if (label === undefined) return null
    const field = label.htmlFor === '' ? label.querySelector('input,select,textarea') : document.getElementById(label.htmlFor)
    return field === null || field === undefined || field.id === '' ? null : '#' + CSS.escape(field.id)
  })()`) || undefined, `the field labelled "${labelText}"`)
}

async function fillLabeled(page: BrowserDriver, label: string, value: string): Promise<void> {
  await page.fill(await fieldSelector(page, label), value)
}

async function selectLabeled(page: BrowserDriver, label: string, value: string): Promise<void> {
  await page.select(await fieldSelector(page, label), value)
}

async function budgetsApi(): Promise<Row> {
  const response = await admin(stack!, '/admin/budgets', { session })
  expect(response.status, `admin budgets: ${apiOf(response)}`).toBe(200)
  return response.body as Row
}

function limits(body: Row): Row[] {
  return rowsOf(body['limits'])
}

function rates(body: Row): Row[] {
  return rowsOf(body['rateLimits'])
}

function exceptions(body: Row): Row[] {
  return rowsOf(body['exceptions'])
}

/**
 * A priced provider/model address. The catalog lists the virtual model
 * `grp_chat` first, but the price catalog has no row for it — sending it while
 * a budget limit binds answers 503 `unpriced` instead of exercising the cap.
 * The virtual model's concrete pair is priced, so use that address.
 */
async function budgetModel(): Promise<string> {
  if (pricedModel.length > 0) return pricedModel
  const response = await admin(stack!, '/admin/catalog', { session })
  const models = rowsOf((response.body as Row | undefined)?.['models'])
  const first = models.find(row => typeof row['id'] === 'string')
  if (first !== undefined) {
    const target = rowsOf(first['targets'])[0]
    const provider = text(target?.['provider']) || 'e2e'
    pricedModel = `${provider}/${text(first['id'])}`
  } else {
    pricedModel = config.upstream.model
  }
  return pricedModel
}

async function chat(prompt: string): Promise<TrafficResult> {
  return await sendChat(stack!, keyPlaintext, {
    model: await budgetModel(),
    prompt,
    maxTokens: 32,
  })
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

describe.skipIf(!enabled)('console E2E — budgets', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env.AIFUDOGS_E2E_CONFIG!, 'utf8')) as E2EConfig
    expect(ALL_SCREENS).toContain('budgets')
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    session = await bootstrapAdmin(stack)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
    keyPlaintext = seed!.keys['key-all'] ?? Object.values(seed!.keys)[0] ?? ''
    expect(keyPlaintext, `no usable key was seeded: ${brief(seed!.issues)}`).not.toHaveLength(0)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
      await writeReport(cases)
    }
  }, 60_000)

  it('switches tabs and verifies/downloads the signed snapshot', async () => {
    await scenario('budgets:tabs-snapshot', async () => {
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Budget & rate limits')
      await browser!.waitForText('Org unit limits')
      await browser!.waitForText('Tag limits')
      await browser!.waitForText('Rate limits')
      await clickDom(browser!, 'button[role="tab"]', 'Allocation & Exception')
      await browser!.waitForText('Allocation')
      await browser!.waitForText('Exceptions')
      const allocation = await browser!.evaluate<string>("document.querySelector('[role=tabpanel]:not([hidden])')?.textContent ?? ''")
      expect(allocation).toContain('Allocation')
      await clickDom(browser!, 'button[role="tab"]', 'Budget & rate limits')
      await browser!.waitForText('Org unit limits')

      const snapshotResponse = await admin(stack!, '/admin/budgets/snapshot', { session })
      expect(snapshotResponse.status, `snapshot: ${apiOf(snapshotResponse)}`).toBe(200)
      const generation = text((snapshotResponse.body as Row | undefined)?.['snapshot'] && ((snapshotResponse.body as Row)['snapshot'] as Row)['generation'])
      expect(generation, `no generation: ${apiOf(snapshotResponse)}`).not.toHaveLength(0)

      await browser!.clickButton('Verify')
      await browser!.waitForText('Snapshot verified')
      const verified = await browser!.bodyText()
      expect(verified).toContain('Verified')
      expect(verified).toContain(`generation ${generation}`)
      const verifyResponse = await admin(stack!, '/admin/budgets/snapshot/verify', {
        method: 'POST', session, body: {},
      })
      expect(verifyResponse.status, `verify API: ${apiOf(verifyResponse)}`).toBe(200)
      expect(text((verifyResponse.body as Row | undefined)?.['ok'])).toBe('true')

      await browser!.clickButton('Download JSON')
      await browser!.waitForText(`Signed snapshot ${generation} downloaded`)
      return `tabs render both panels; snapshot generation ${generation}, counts ${brief((verifyResponse.body as Row)['counts'])}; UI Verify+Download; GET ${apiOf(snapshotResponse)}`
    })
  }, 120_000)

  it('creates a tag through the dialog, binds a key and asserts the three API rows', async () => {
    await scenario('budgets:tag-create', async () => {
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      const before = await budgetsApi()
      const keyRow = (await admin(stack!, '/admin/keys', { session })).body
      const keyId = text(rowsOf(keyRow).find(row => text(row['name']) === 'key-all')?.['id'])
      expect(keyId, 'the seeded key-all row is missing').not.toHaveLength(0)

      await clickDom(browser!, 'button', 'New budget tag')
      await waitDialog(browser!, 'New budget tag')
      await fillLabeled(browser!, 'Name', 'e2e-ui-tag')
      await fillLabeled(browser!, 'Hard limit', '0.01')
      await browser!.select('dialog[open] select[aria-label="API key target"]', keyId)
      await clickInDialog(browser!, 'Add')
      await until(async () => await browser!.evaluate<number>("document.querySelectorAll('dialog[open] .filter-chip').length") > 0
        || undefined, 'the bound-key chip in the tag dialog')
      await clickInDialog(browser!, 'Create tag')
      await waitSuccess(browser!, 'Budget tag')
      await dialogClosing(browser!)

      const after = await budgetsApi()
      const tag = rowsOf(after['tags']).find(row => text(row['name']) === 'e2e-ui-tag')
      expect(tag, `the tag row is missing: ${apiOf({ status: 200, body: after, headers: new Headers() })}`).toBeDefined()
      tagId = text(tag!['id'])
      const limit = limits(after).find(row => text(row['targetKind']) === 'budget_tag' && text(row['targetId']) === tagId)
      expect(text(limit?.['hardMicros']), `no tag limit: ${brief(limits(after))}`).toBe('10000')
      const keys = rowsOf((await admin(stack!, '/admin/keys', { session })).body)
      expect(brief(keys.find(row => text(row['id']) === keyId)?.['budgetTags'])).toContain(tagId)
      expect(limits(before).length + 1).toBe(limits(after).length)

      // Two admitted requests give the consumption roll-up real spend to show.
      const admitted = []
      for (let index = 0; index < 2; index++) admitted.push(await chat(`E2E tag binding ${index}`))
      expect(admitted.map(result => result.status).join(','), `tag binding did not admit traffic: ${admitted.map(trafficOf).join(' | ')}`).toBe('200,200')
      return `tag ${tagId} created with hardMicros 10000, key ${keyId} bound, model ${pricedModel}; admitted ${admitted.map(result => result.status).join(',')}; limits ${brief(limits(after))}`
    })
  }, 120_000)

  it('reaches DELETE /admin/budgets/tags/:id from the row and names a live reference', async () => {
    await scenario('budgets:tag-delete-control', async () => {
      expect(tagId, 'the tag-create case did not run').not.toHaveLength(0)
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      const controls = await browser!.evaluate<string[]>(`(() => {
        const row = [...document.querySelectorAll('table.tbl tbody tr')]
          .find(node => (node.textContent ?? '').includes(${JSON.stringify(TAG_NAME)}))
        return row === undefined ? [] : [...row.querySelectorAll('button')].map(node =>
          (node.getAttribute('aria-label') ?? '') + '|' + (node.textContent ?? '').trim())
      })()`)
      // The limit's Delete stays; a distinct tag-delete affordance must reach
      // DELETE /admin/budgets/tags/:id. A limit button cannot satisfy this.
      expect(controls.some(control => control.startsWith(`Delete ${TAG_NAME}|`)),
        `the tag limit's Delete control is missing: ${brief(controls)}`).toBe(true)
      expect(controls.some(control => /delete[^|]*tag|remove[^|]*tag|tag[^|]*(delete|remove)/i.test(control)),
        `DELETE /admin/budgets/tags/:id is unreachable from the row: ${brief(controls)}`).toBe(true)

      const before = await budgetsApi()
      expect(rowsOf(before['tags']).some(row => text(row['id']) === tagId), 'the tag vanished before the delete check').toBe(true)

      await clickDom(browser!, `button[aria-label="Delete tag ${TAG_NAME}"]`)
      await waitDialog(browser!, 'Delete budget tag')
      await clickInDialog(browser!, 'Delete tag')
      // The tag still carries a live key and a limit: the store refuses it and
      // the console names the blocker verbatim (AP8), leaving the tag intact.
      await browser!.waitForText('still carried by')
      await clickInDialog(browser!, 'Cancel')
      await dialogClosing(browser!)
      const after = await budgetsApi()
      expect(rowsOf(after['tags']).some(row => text(row['id']) === tagId),
        `the refused tag was deleted: ${brief(after['tags'])}`).toBe(true)
      return `tag ${tagId}: row offers Delete-limit and Delete-tag; DELETE refused with "still carried by"; tag survived; controls ${brief(controls)}`
    })
  }, 90_000)

  it('creates, edits and deletes a unit limit through the rendered dialogs', async () => {
    await scenario('budgets:unit-limit-crud', async () => {
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Org unit limits')
      const dept = seed!.units.find(unit => unit.name === 'e2e-department')!
      expect(dept, `no seeded department: ${brief(seed!.units)}`).toBeDefined()
      const before = await budgetsApi()

      await clickDom(browser!, 'button', 'New limit')
      await waitDialog(browser!, 'New org unit budget limit')
      await selectLabeled(browser!, 'Window', 'monthly')
      await selectLabeled(browser!, 'Target', dept.id)
      await fillLabeled(browser!, 'Warn', '0.50')
      await fillLabeled(browser!, 'Hard', '100')
      await clickInDialog(browser!, 'Create limit')
      await waitSuccess(browser!, 'Budget limit')
      await dialogClosing(browser!)

      const created = limits(await budgetsApi()).find(row =>
        text(row['targetKind']) === 'unit' && text(row['targetId']) === dept.id)
      expect(text(created?.['hardMicros']), `the unit limit was not created: ${brief(limits(await budgetsApi()))}`).toBe('100000000')

      await clickDom(browser!, `button[aria-label="Edit ${dept.name}"]`)
      await waitDialog(browser!, 'Edit limit')
      await fillLabeled(browser!, 'Hard', '200')
      await clickInDialog(browser!, 'Save')
      await waitSuccess(browser!, 'Budget limit')
      await dialogClosing(browser!)
      const edited = limits(await budgetsApi()).find(row => text(row['targetId']) === dept.id)
      expect(text(edited?.['hardMicros']), `the edit did not land: ${brief(edited)}`).toBe('200000000')

      await clickDom(browser!, `button[aria-label="Delete ${dept.name}"]`)
      await waitDialog(browser!, 'Delete limit')
      await clickInDialog(browser!, 'Delete')
      await waitSuccess(browser!, 'Budget limit')
      await dialogClosing(browser!)
      const after = await budgetsApi()
      expect(limits(after).some(row => text(row['targetId']) === dept.id), 'the unit limit survived deletion').toBe(false)
      expect(limits(after).length).toBe(limits(before).length)
      return `unit ${dept.id}: created 100000000, edited 200000000, deleted; before=${limits(before).length} after=${limits(after).length}`
    })
  }, 150_000)

  it('creates and deletes a rate limit through the rendered dialogs', async () => {
    await scenario('budgets:rate-limit-crud', async () => {
      expect(tagId, 'the tag-create case did not run').not.toHaveLength(0)
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Rate limits')
      const before = await budgetsApi()

      await clickDom(browser!, 'button', 'New rate limit')
      await waitDialog(browser!, 'New rate limit')
      await selectLabeled(browser!, 'Binds to', 'budget_tag')
      await browser!.select('dialog[open] select[aria-label="budget tag target"]', tagId)
      await fillLabeled(browser!, 'RPM', '1')
      await clickInDialog(browser!, 'Create rate limit')
      await waitSuccess(browser!, 'Rate limit')
      await dialogClosing(browser!)

      const created = rates(await budgetsApi()).find(row => text(row['targetId']) === tagId)
      expect(text(created?.['rpm']), `the rate limit was not created: ${brief(rates(await budgetsApi()))}`).toBe('1')
      const rateId = text(created!['id'])
      // Rate-limit rows name their bound target, not the limit id. The tag
      // table carries the same aria-label, so disambiguate by the button's
      // title ("Delete rate limit" vs "Delete limit").
      await clickDom(browser!, `button[title="Delete rate limit"][aria-label="Delete ${TAG_NAME}"]`)
      await waitDialog(browser!, 'Delete rate limit')
      await clickInDialog(browser!, 'Delete')
      await waitSuccess(browser!, 'Rate limit')
      await dialogClosing(browser!)
      const after = await budgetsApi()
      expect(rates(after).some(row => text(row['id']) === rateId), `rate ${rateId} survived: ${brief(rates(after))}`).toBe(false)
      expect(rates(after).length).toBe(rates(before).length)
      return `rate ${rateId} (rpm 1) created and deleted; before=${rates(before).length} after=${rates(after).length}`
    })
  }, 150_000)

  it('creates and removes an exception through the Allocation tab', async () => {
    await scenario('budgets:exception-crud', async () => {
      expect(tagId, 'the tag-create case did not run').not.toHaveLength(0)
      await browser!.gotoScreen('budgets')
      await clickDom(browser!, 'button[role="tab"]', 'Allocation & Exception')
      await browser!.waitForText('Exceptions')
      const before = await budgetsApi()

      await clickDom(browser!, 'button', 'New exception')
      await waitDialog(browser!, 'New budget exception')
      await browser!.select('#excTarget', tagId)
      await browser!.fill('#excExtra', '10')
      await clickInDialog(browser!, 'Create exception')
      await waitSuccess(browser!, 'Exception')
      await dialogClosing(browser!)

      const created = exceptions(await budgetsApi()).find(row => text(row['targetId']) === tagId)
      expect(text(created?.['extraMicros']), `the exception was not created: ${brief(exceptions(await budgetsApi()))}`).toBe('10000000')
      await clickDom(browser!, `button[aria-label="Remove exception for ${TAG_NAME}"]`)
      await waitDialog(browser!, 'Remove exception')
      await clickInDialog(browser!, 'Remove')
      await waitSuccess(browser!, 'Exception')
      await dialogClosing(browser!)
      const after = await budgetsApi()
      expect(exceptions(after).some(row => text(row['targetId']) === tagId), 'the exception survived removal').toBe(false)
      expect(exceptions(after).length).toBe(exceptions(before).length)
      return `exception on ${tagId} created (extra 10000000) and removed; rows ${exceptions(before).length} -> ${exceptions(after).length}`
    })
  }, 150_000)

  it('refuses budget-drain traffic with 402 budget_exceeded', async () => {
    await scenario('budgets:drain-status-402', async () => {
      expect(tagId, 'the tag-create case did not run').not.toHaveLength(0)
      // Tighten the live limit through the UI before generating traffic.
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      await clickDom(browser!, `button[aria-label="Edit ${TAG_NAME}"]`)
      await waitDialog(browser!, 'Edit limit')
      await fillLabeled(browser!, 'Hard', '0.000001')
      await clickInDialog(browser!, 'Save')
      await waitSuccess(browser!, 'Budget limit')
      await dialogClosing(browser!)
      const tightened = limits(await budgetsApi()).find(row => text(row['targetId']) === tagId)
      expect(text(tightened?.['hardMicros']), `the tightened limit did not land: ${brief(tightened)}`).toBe('1')

      const seen: TrafficResult[] = []
      for (let attempt = 0; attempt < 8; attempt++) {
        const result = await chat(`E2E budget drain ${attempt}`)
        seen.push(result)
        if (result.status >= 400) break
      }
      const refusal = seen.at(-1)!
      const statuses = seen.map(result => result.status).join(',')
      const named = text((refusal.body as Row | undefined)?.['error'] && (((refusal.body as Row)['error'] as Row)['code']))
      // core/errors.ts maps budget_exceeded to 402; rate_limited is the 429.
      expect(refusal.status, `drain statuses ${statuses}, refusal ${trafficOf(refusal)}, code ${named}`).toBe(402)
      expect(named, `refusal code: ${trafficOf(refusal)}`).toBe('budget_exceeded')
      return `drain statuses ${statuses}; refusal ${trafficOf(refusal)} code ${named}`
    })
  }, 180_000)

  it('shows consumption and recovers to 200 after raising the limit in the UI', async () => {
    await scenario('budgets:raise-limit-recovery', async () => {
      expect(tagId, 'the tag-create case did not run').not.toHaveLength(0)
      // Arrange: remove any rate limit on this tag so the only refusal is spend.
      const stale = rates(await budgetsApi()).filter(row => text(row['targetId']) === tagId)
      for (const rate of stale) {
        const response = await admin(stack!, `/admin/budgets/rate-limits/${encodeURIComponent(text(rate['id']))}`, {
          method: 'DELETE', session,
        })
        expect(response.status, `cleanup rate limit: ${apiOf(response)}`).toBeLessThan(400)
      }

      const before = await chat('E2E recovery: still capped')
      const named = text(((before.body as Row | undefined)?.['error'] as Row | undefined)?.['code'])
      expect([402, 429], `unexpected refusal: ${trafficOf(before)}`).toContain(before.status)
      expect(['budget_exceeded', 'rate_limited'], `unnamed refusal: ${trafficOf(before)}`).toContain(named)

      const consumption = await admin(stack!, '/admin/budgets/consumption', { session })
      expect(consumption.status, `consumption: ${apiOf(consumption)}`).toBe(200)
      const entries = rowsOf((consumption.body as Row | undefined)?.['entries'])
      const entry = entries.find(row => text(row['targetKind']) === 'budget_tag' && text(row['targetId']) === tagId)
      expect(entry, `no consumption entry: ${apiOf(consumption)}`).toBeDefined()
      expect(Number(entry!['spentMicros']), `no spend in the roll-up: ${brief(entry)}`).toBeGreaterThan(0)

      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      await until(async () => await browser!.evaluate<number>(`
        [...document.querySelectorAll('table.tbl tbody tr')]
          .filter(node => (node.textContent ?? '').includes(${JSON.stringify(TAG_NAME)}))
          .reduce((count, node) => count + node.querySelectorAll('.meter').length, 0)
      `) > 0 || undefined, 'a consumption meter on the tag limit row')
      const meters = await browser!.evaluate<number>(`
        [...document.querySelectorAll('table.tbl tbody tr')]
          .filter(node => (node.textContent ?? '').includes(${JSON.stringify(TAG_NAME)}))
          .reduce((count, node) => count + node.querySelectorAll('.meter').length, 0)
      `)
      expect(meters).toBeGreaterThan(0)

      await clickDom(browser!, `button[aria-label="Edit ${TAG_NAME}"]`)
      await waitDialog(browser!, 'Edit limit')
      await fillLabeled(browser!, 'Hard', '100')
      await clickInDialog(browser!, 'Save')
      await waitSuccess(browser!, 'Budget limit')
      await dialogClosing(browser!)
      const raised = limits(await budgetsApi()).find(row => text(row['targetId']) === tagId)
      expect(text(raised?.['hardMicros']), `the raised limit did not land: ${brief(raised)}`).toBe('100000000')

      const after = await chat('E2E recovery: headroom restored')
      expect(after.status, `the raised limit did not admit traffic: ${trafficOf(after)}`).toBe(200)
      return `refusal ${trafficOf(before)} code ${named}; spentMicros ${text(entry!['spentMicros'])}; ${meters} meter(s); raised to 100000000; recovered ${trafficOf(after)}`
    })
  }, 180_000)

  it('gates budget writes on budget:write for a viewer session', async () => {
    await scenario('budgets:capability-budget-write', async () => {
      const token = await viewerToken('e2e-budget-viewer')
      const before = await budgetsApi()
      const denied = await admin(stack!, '/admin/budgets/limits', {
        method: 'POST',
        token,
        body: { targetKind: 'unit', targetId: seed!.units[0]!.id, window: 'monthly', hardMicros: 1 },
      })
      expect(denied.status, `viewer budget write: ${apiOf(denied)}`).toBe(403)
      expect((await budgetsApi()).limits).toEqual(before.limits)

      const viewer = await launchBrowser(config, stack!.base)
      try {
        await viewer.signIn(await viewerToken('e2e-budget-viewer-ui'))
        await viewer.gotoScreen('budgets')
        await viewer.waitForText('Tag limits')
        const writes = await viewer.evaluate<string[]>(`
          [...document.querySelectorAll('button')]
            .filter(node => node.getClientRects().length > 0)
            .filter(node => /New limit|New budget tag|New rate limit|New exception/.test(node.textContent ?? ''))
            .map(node => (node.textContent ?? '').trim())
        `)
        expect(writes, `viewer budget controls: ${brief(writes)}`).toEqual([])
      } finally {
        await viewer.close()
      }
      return `viewer POST ${apiOf(denied)}; limits unchanged; UI budget write controls: none`
    })
  }, 150_000)
})
