// SPDX-License-Identifier: Apache-2.0
/**
 * L4 system journey: Plugins reports the runtime's startup plan and nothing
 * else (plan §11, §15). The phase strip and inventory are reconciled against
 * `GET /admin/catalog`; the table sorts in view only; there are no write
 * controls; and a missing or failed inventory gets its named state, never a
 * guessed empty plan.
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PHASES } from '../../../../packages/console-app/src/lib/manifest.ts'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import { admin } from '../harness/session.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath, until } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let catalogBody: Record<string, unknown>

type Json = Record<string, unknown>

function objectOf(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function arrayOf(value: unknown): readonly Json[] {
  return Array.isArray(value) ? value as Json[] : []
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

/** Poll inside the page for a render change: the spec itself never sleeps. */
async function untilExpression(driver: BrowserDriver, expression: string, label: string): Promise<void> {
  const ok = await driver.evaluate<boolean>(`new Promise(resolve => {
    const deadline = Date.now() + 20000
    const tick = () => {
      let value = false
      try { value = Boolean(${expression}) } catch { value = false }
      if (value) return resolve(true)
      if (Date.now() > deadline) return resolve(false)
      setTimeout(tick, 50)
    }
    tick()
  })`)
  expect(ok, label).toBe(true)
}

/** The plugin inventory the shipped catalog actually reported. */
function inventory(): readonly Json[] {
  return arrayOf(catalogBody['plugins'])
}

/** The same coverage rule the screen uses, computed from the catalog only. */
function expectedPhaseValue(phase: string): string {
  const plugins = inventory()
  const scoped = plugins.reduce(
    (total, plugin) => total + arrayOf(plugin['phases']).filter(entry => text(entry['phase']) === phase).length,
    0,
  )
  if (phase === 'streamChunk') {
    const inspectors = plugins.filter(plugin => plugin['streamInspector'] === true).length
    const telemetry = objectOf(catalogBody['telemetry'])
    const reported = objectOf(telemetry['phases'])['streamChunk'] !== undefined
    if ((inspectors > 0 || scoped > 0 || reported) && scoped === 0) {
      return `${String(inspectors)} stream inspector${inspectors === 1 ? '' : 's'}`
    }
  }
  return scoped === 0 ? 'not present' : `${String(scoped)} handler${scoped === 1 ? '' : 's'}`
}

interface PluginRow {
  readonly name: string
  readonly priority: string
  readonly phases: string
  readonly policies: string
  readonly extra: string
}

async function tableRows(driver: BrowserDriver): Promise<readonly PluginRow[]> {
  return await driver.evaluate<readonly PluginRow[]>(`[...document.querySelectorAll('table.tbl tbody tr')]
    .map(row => {
      const cells = [...row.querySelectorAll('td')].map(cell => (cell.textContent || '').trim())
      return { name: cells[0] ?? '', priority: cells[1] ?? '', phases: cells[2] ?? '', policies: cells[3] ?? '', extra: cells[4] ?? '' }
    })`)
}

/** Read every inventory page, not just the first ten rows of the paged table. */
async function allRows(driver: BrowserDriver): Promise<readonly PluginRow[]> {
  const backToFirst = await driver.evaluate<boolean>(`(() => {
    const page = document.querySelector('button.pager__page[aria-label="Page 1"]')
    if (!(page instanceof HTMLButtonElement) || page.getAttribute('aria-current') === 'page') return false
    page.click()
    return true
  })()`)
  if (backToFirst) {
    await untilExpression(driver,
      `document.querySelector('button.pager__page[aria-label="Page 1"]')?.getAttribute('aria-current') === 'page'`,
      'the first inventory page')
  }
  const rows: PluginRow[] = []
  for (;;) {
    rows.push(...await tableRows(driver))
    const range = await driver.evaluate<string>(`document.querySelector('.pager__range')?.textContent ?? ''`)
    const clicked = await driver.evaluate<boolean>(`(() => {
      const next = [...document.querySelectorAll('.pager__controls button')]
        .find(button => (button.textContent || '').trim() === 'Next')
      if (!(next instanceof HTMLButtonElement) || next.disabled) return false
      next.click()
      return true
    })()`)
    if (!clicked) return rows
    await untilExpression(driver,
      `document.querySelector('.pager__range')?.textContent !== ${JSON.stringify(range)}`,
      'the next inventory page')
  }
}

/** Read the phase conduit in DOM order (two binding rows). */
async function phaseStrip(driver: BrowserDriver): Promise<ReadonlyMap<string, string>> {
  const pairs = await driver.evaluate<readonly { phase: string; value: string }[]>(`[...document.querySelectorAll('.binding__step')]
    .map(step => ({
      phase: (step.querySelector('.binding__k')?.textContent || '').trim(),
      value: (step.querySelector('.binding__v')?.textContent || '').trim(),
    }))`)
  return new Map(pairs.map(pair => [pair.phase, pair.value]))
}

/**
 * Patch the catalog response on the live page, then move through the rail with
 * a client-side navigation so react-query refetches through the patched fetch.
 * A full `gotoScreen` would reset the patch before the request is made.
 */
async function withCatalogResponse(driver: BrowserDriver, rewrite: string): Promise<void> {
  await driver.evaluate(`(() => {
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => original(input, init).then(async response => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if (!String(url).includes('/admin/api/admin/catalog')) return response
      const type = response.headers.get('content-type') ?? ''
      if (!type.includes('application/json')) return response
      ${rewrite}
      return response
    })
    return true
  })()`)
  const started = await driver.evaluate<boolean>(`(() => {
    const away = document.querySelector('a.rail__item[href="/console/overview"]')
    if (!(away instanceof HTMLAnchorElement)) return false
    away.click()
    return true
  })()`)
  expect(started, 'the rail can navigate away from Plugins').toBe(true)
  await driver.waitForText('Overview')
  const returned = await driver.evaluate<boolean>(`(() => {
    const back = document.querySelector('a.rail__item[href="/console/plugins"]')
    if (!(back instanceof HTMLAnchorElement)) return false
    back.click()
    return true
  })()`)
  expect(returned, 'the rail can navigate back to Plugins').toBe(true)
}

describe.skipIf(!enabled)('console E2E — plugins', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
    const response = await admin(stack, '/admin/catalog', { session: seed.admin })
    expect(response.status).toBe(200)
    catalogBody = objectOf(response.body)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('reconciles the runtime plan and the phase strip with GET /admin/catalog', async () => {
    await scenario('plugins:catalog:plan', async () => {
      const plugins = inventory()
      expect(plugins.length, 'the data plane reported a plugin inventory').toBeGreaterThan(0)

      await browser!.gotoScreen('plugins')
      await browser!.waitForText('Runtime plan')
      await untilExpression(
        browser!,
        'document.querySelectorAll("tbody tr").length > 1',
        'the runtime-plan rows',
      )
      const rows = await allRows(browser!)
      expect(rows.map(row => row.name).sort()).toEqual(plugins.map(plugin => text(plugin['name'])).sort())

      for (const plugin of plugins) {
        const row = rows.find(entry => entry.name === text(plugin['name']))
        expect(row, `plugin ${text(plugin['name'])} is in the table`).toBeDefined()
        expect(row!.priority).toBe(String(plugin['priority'] ?? ''))
        for (const entry of arrayOf(plugin['phases'])) {
          const phase = text(entry['phase'])
          expect(row!.phases, `${row!.name} lists ${phase}`).toContain(phase)
          expect(row!.policies, `${row!.name} lists the ${phase} policy`).toContain(text(entry['policy']))
        }
        if (plugin['streamInspector'] === true) {
          expect(row!.extra).toContain('stream inspector')
        }
      }

      const strip = await phaseStrip(browser!)
      expect(strip.size, 'every runtime phase is drawn once').toBe(PHASES.length)
      for (const phase of PHASES) {
        expect(strip.get(phase), `${phase} reports the catalog count or its named state`).toBe(expectedPhaseValue(phase))
      }
      return `${plugins.length} plugins, ${PHASES.length} phases, all equal to the catalog`
    })
  })

  it('sorts the inventory in view only', async () => {
    await scenario('plugins:sorting', async () => {
      expect(inventory().length, 'sorting needs more than one declared plugin').toBeGreaterThan(1)
      await browser!.gotoScreen('plugins')
      await browser!.waitForText('Runtime plan')
      // The plan arrives through the catalog query; wait for its rows before
      // taking the baseline order, or the comparison is against an empty list.
      await untilExpression(
        browser!,
        'document.querySelectorAll("tbody tr").length > 1',
        'the runtime-plan rows',
      )

      const expected = inventory().map(plugin => text(plugin['name'])).sort((a, b) => a.localeCompare(b))
      const names = (await allRows(browser!)).map(row => row.name)
      expect(names).toEqual(expected)

      const clickedName = await browser!.evaluate<boolean>(`(() => {
        const header = document.querySelector('button[aria-label^="Sort by Plugin"]')
        if (!(header instanceof HTMLButtonElement)) return false
        header.click()
        return true
      })()`)
      expect(clickedName, 'the Plugin header sorts by name').toBe(true)
      await untilExpression(
        browser!,
        `document.querySelector('button[aria-label^="Sort by Plugin"]')?.closest('th')?.getAttribute('aria-sort') === 'descending'`,
        'the name column flipped to descending',
      )
      const reversed = (await allRows(browser!)).map(row => row.name)
      expect(reversed).toEqual([...expected].reverse())

      const clickedPriority = await browser!.evaluate<boolean>(`(() => {
        const header = document.querySelector('button[aria-label^="Sort by Default priority"]')
        if (!(header instanceof HTMLButtonElement)) return false
        header.click()
        return true
      })()`)
      expect(clickedPriority, 'the priority header sorts numerically').toBe(true)
      await untilExpression(
        browser!,
        `document.querySelector('button[aria-label^="Sort by Default priority"]')?.closest('th')?.getAttribute('aria-sort') === 'ascending'`,
        'the priority column sorted ascending',
      )
      const priorities = (await allRows(browser!)).map(row => Number(row.priority))
      expect(priorities).toEqual([...priorities].sort((a, b) => a - b))

      // Sorting is view-only: the server's plan is unchanged by either click.
      const after = await admin(stack!, '/admin/catalog', { session: seed!.admin })
      expect(after.status).toBe(200)
      expect(arrayOf(objectOf(after.body)['plugins']).map(row => text(row['name'])).sort())
        .toEqual(inventory().map(row => text(row['name'])).sort())
      return `name asc -> desc, priority asc; plan unchanged`
    })
  })

  it('offers no write controls on the read-only plan', async () => {
    await scenario('plugins:read-only', async () => {
      await browser!.gotoScreen('plugins')
      await browser!.waitForText('Runtime plan')
      const controls = await browser!.evaluate<{ buttons: readonly string[]; fields: number }>(`(() => ({
        buttons: [...document.querySelectorAll('main button')].map(button =>
          button.getAttribute('aria-label') || (button.textContent || '').trim()),
        fields: document.querySelectorAll('main input, main select, main textarea').length,
      }))()`)
      expect(controls.fields, 'the plan has no editable fields').toBe(0)
      for (const label of controls.buttons) {
        expect(/^(Sort by|Previous|Next|Page \d+)/.test(label), `unexpected control "${label}"`).toBe(true)
      }
      expect(controls.buttons.some(label => /edit|delete|save|create|apply/i.test(label)), 'no write affordance').toBe(false)
      return `${controls.buttons.length} sort buttons, 0 fields`
    })
  })

  it('names an empty inventory instead of inventing plugins', async () => {
    await scenario('plugins:empty-state', async () => {
      await browser!.gotoScreen('overview')
      await withCatalogResponse(browser!, `const body = await response.clone().json(); return new Response(JSON.stringify({ ...body, plugins: [] }), { status: 200, headers: { 'content-type': 'application/json' } });`)
      await browser!.waitForText('The reported plan is empty')
      expect(await browser!.bodyText()).toContain('A gateway with no plugins cannot authenticate, authorize or route')
      await browser!.gotoScreen('plugins')
      await browser!.waitForText('Runtime plan')
      return 'empty plan named, not drawn as zero'
    })
  })

  it('names a failed catalog read and offers a retry', async () => {
    await scenario('plugins:error-state', async () => {
      await browser!.gotoScreen('overview')
      await withCatalogResponse(browser!, `return new Response(JSON.stringify({ error: { code: 'internal_error', message: 'the catalog is down' } }), { status: 500, headers: { 'content-type': 'application/json' } });`)
      // A failed refetch keeps the previous plan and says so; a cold failure
      // says "could not be read". Both are named states with a retry.
      await until(async () => {
        const text = await browser!.bodyText()
        return /plugin inventory could not be (refreshed|read)/.test(text) ? text : undefined
      }, 'a named plugin inventory failure', 15_000)
      expect(await browser!.bodyText()).toContain('Retry')
      await browser!.gotoScreen('plugins')
      await browser!.waitForText('Runtime plan')
      return 'read error named with a retry path'
    })
  })

  it('reports no uncaught browser exceptions', async () => {
    await scenario('plugins:browser:exceptions', async () => {
      const failures = browser!.exceptions()
      expect(failures).toEqual([])
      return 'none'
    })
  })
})
