// SPDX-License-Identifier: Apache-2.0
/**
 * Console E2E — Serve / pricing (plan §11, §12 journey 8).
 *
 * Reads the rate card, edits the price authority and all four rates, resets to
 * the reported catalog, then publishes a signed generation. The settled ledger
 * row of a real request is the witness: the same provider usage must cost a
 * different `costMicros` after the price publish (AP3 — usage stays the truth).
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
import { readLedger } from '../harness/metrics.ts'
import { expectedMicros, sendChat } from '../harness/traffic.ts'
import type { RateCardPer1M, TrafficResult } from '../harness/traffic.ts'
import { appendCase } from '../harness/report.ts'

process.env['E2E_PRICE_KEY'] ??= 'e2e-price-placeholder'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
// The console edits per-1M rates; publishing folds them back to authored
// per-1K values (control/src/catalog-pricing.ts). Per-1M is also exactly
// micros per token, so the billed cost of N tokens is N × this rate.
const NEW_RATES: RateCardPer1M = {
  input: 10,
  output: 20,
  cacheRead: 4,
  cacheWrite: 5,
}
// The seeded registry reports 0.001/0.002 per 1K — 1/2 per 1M, no cache rates.
const OLD_RATES: RateCardPer1M = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }
let config!: E2EConfig
let stack!: Stack
let browser!: BrowserDriver
let seed!: SeedResult
let modelId = ''
let directModel = ''
let key = ''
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

async function clickInDialog(text: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return false
    const button = [...dialog.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim().includes(${JSON.stringify(text)}))
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the dialog button "${text}"`)
}

/** SPA rail navigation keeps the provider workspace that a publish needs. */
async function clickRail(screenId: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const link = [...document.querySelectorAll('a.rail__item')].find(entry =>
      (entry.getAttribute('href') ?? '').includes(${JSON.stringify(`/${screenId}`)}))
    if (link === undefined) return false
    link.click()
    return true
  })()`) ? true : undefined, `the rail link to ${screenId}`)
}

async function openRateEditor(): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const button = document.querySelector('button[aria-label=${JSON.stringify(`Edit prices for ${modelId}`)}]')
    if (button === null || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the price editor for ${modelId}`)
  await until(async () => await browser.evaluate<boolean>(`Boolean(document.querySelector('input[aria-label=${JSON.stringify(`input USD for ${modelId}`)}]'))`)
    ? true : undefined, 'the editable rate fields')
}

async function setRates(rates: Readonly<Record<keyof typeof NEW_RATES, number>>): Promise<void> {
  // A hand-edited list is manual by design: no upstream digest may survive
  // the edit and masquerade as the rate's authority (AP8).
  await browser.select('select[aria-label="Pricing source for USD"]', 'manual')
  const fields: ReadonlyArray<readonly [string, number]> = [
    ['input', rates.input],
    ['output', rates.output],
    ['cacheRead', rates.cacheRead],
    ['cacheWrite', rates.cacheWrite],
  ]
  for (const [field, value] of fields) {
    await browser.fill(`input[aria-label=${JSON.stringify(`${field} USD for ${modelId}`)}]`, String(value))
  }
}

/** Save is the only editor gesture that writes the price draft. */
async function saveEditor(buttonText: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const editor = document.querySelector('.price-editor')
    if (editor === null) return false
    const button = [...editor.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(buttonText)})
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the editor button "${buttonText}"`)
  await until(async () => await browser.evaluate<boolean>('document.querySelector(".price-editor") === null')
    ? true : undefined, 'the editor to close')
}

/** One settled ledger row and the provider usage that produced its billed cost. */
async function settledCost(prompt: string): Promise<{
  readonly cost: number
  readonly usage?: TrafficResult['usage']
} | undefined> {
  const before = await readLedger(stack)
  const reply = await sendChat(stack, key, { model: directModel, prompt, maxTokens: 32 })
  expect(reply.status, JSON.stringify(reply.body)).toBe(200)
  await until(async () => (await readLedger(stack)).length > before.length ? true : undefined,
    'a new settled ledger row for the priced request')
  const rows = (await readLedger(stack)).slice(before.length)
  const priced = rows.filter(row => typeof (row?.costMicros ?? row?.effectiveCostMicros ?? row?.contractCostMicros) === 'number')
  const last = priced.at(-1)
  if (last === undefined) return undefined
  return {
    cost: Number(last.costMicros ?? last.effectiveCostMicros ?? last.contractCostMicros),
    ...(reply.usage === undefined ? {} : { usage: reply.usage }),
  }
}

describe.skipIf(!enabled)('console E2E — pricing', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
    const catalog = await get('/admin/catalog')
    const first = Array.isArray(catalog?.models) ? catalog.models[0] : undefined
    modelId = String(first?.id ?? '')
    directModel = `${first?.targets?.[0]?.provider ?? 'e2e'}/${modelId}`
    key = seed.keys['key-narrow'] ?? Object.values(seed.keys)[0]!
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('reads the price catalog overview from the catalog', async () => {
    await recordCase('pricing:rate-card-read', async () => {
      await browser.gotoScreen('pricing')
      await browser.waitForText('Price catalog overview')
      // The region heading renders before the catalog query settles; wait for
      // a real readout so the assertion is about data, not timing.
      await browser.waitForText('Models priced')
      const text = await browser.bodyText()
      const catalog = await get('/admin/catalog')
      const rateCard = catalog?.rateCard
      observed = JSON.stringify({
        overviewOnScreen: text.includes('Price catalog overview'),
        pricedTileOnScreen: text.includes('Models priced'),
        sourcesOnScreen: text.includes('Price sources'),
        cardVersion: rateCard?.version,
        skus: rateCard?.skus === undefined ? 0 : Object.keys(rateCard.skus).length,
        models: Array.isArray(catalog?.models) ? catalog.models.length : 0,
      })
      expect(observed).toContain('"overviewOnScreen":true')
      expect(observed).toContain('"sourcesOnScreen":true')
      expect(Array.isArray(catalog?.models) && catalog.models.length > 0, 'the catalog has priced models').toBe(true)
    })
  }, 120_000)

  it('saves a manual rate draft without moving the active catalog, then clears it', async () => {
    await recordCase('pricing:edit-reset', async () => {
      // A price publish sends the whole registry, so every provider must carry
      // a credential reference. Set it through the real provider dialog first.
      await browser.gotoScreen('routing')
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = document.querySelector('button[aria-label="Edit e2e"]')
        if (button === null) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the e2e provider edit dialog')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#provider-credential-ref"))') ? true : undefined,
        'the provider credential reference field')
      await browser.fill('#provider-credential-ref', 'E2E_PRICE_KEY')
      await clickInDialog('Save')
      await browser.waitForText('Provider e2e saved to the local draft')

      await browser.gotoScreen('pricing')
      await browser.waitForText('Model prices')
      await openRateEditor()
      const original = await browser.evaluate<Record<string, string>>(`(() => {
        const value = field => {
          const input = document.querySelector('input[aria-label="' + field + ' USD for ' + ${JSON.stringify(modelId)} + '"]')
          return input === null ? '' : input.value
        }
        return { input: value('input'), output: value('output'), cacheRead: value('cacheRead'), cacheWrite: value('cacheWrite') }
      })()`)
      await setRates(NEW_RATES)
      const edited = await browser.evaluate<Record<string, string>>(`(() => {
        const value = field => {
          const input = document.querySelector('input[aria-label="' + field + ' USD for ' + ${JSON.stringify(modelId)} + '"]')
          return input === null ? '' : input.value
        }
        return {
          input: value('input'),
          output: value('output'),
          cacheRead: value('cacheRead'),
          cacheWrite: value('cacheWrite'),
        }
      })()`)
      expect(edited.input).toBe(String(NEW_RATES.input))
      expect(edited.output).toBe(String(NEW_RATES.output))
      expect(edited.cacheRead).toBe(String(NEW_RATES.cacheRead))
      expect(edited.cacheWrite).toBe(String(NEW_RATES.cacheWrite))

      // Save writes the price draft only; the active catalog must not move
      // until Publish (the whole point of the draft/publish split).
      const beforePublish = await get('/admin/catalog')
      const beforeModel = (beforePublish?.models ?? []).find((entry: any) => entry?.id === modelId)
      await saveEditor('Save')
      const afterDraft = await get('/admin/catalog')
      const afterModel = (afterDraft?.models ?? []).find((entry: any) => entry?.id === modelId)
      expect(afterModel?.pricing?.inputPer1k, 'Publish is the only write that bills').toBe(beforeModel?.pricing?.inputPer1k)

      // Re-open the editor: the saved fields survive locally even though the
      // reported catalog has not been published yet.
      await openRateEditor()
      const saved = await browser.evaluate<Record<string, string>>(`(() => {
        const value = field => {
          const input = document.querySelector('input[aria-label="' + field + ' USD for ' + ${JSON.stringify(modelId)} + '"]')
          return input === null ? '' : input.value
        }
        return { input: value('input'), output: value('output'), cacheRead: value('cacheRead'), cacheWrite: value('cacheWrite') }
      })()`)
      expect(saved, 'the saved draft survives a re-open').toEqual(edited)

      // Clear + Save empties the manual rates; only the in-editor draft moves.
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const editor = document.querySelector('.price-editor')
        if (editor === null) return false
        const button = [...editor.querySelectorAll('button')].find(entry =>
          (entry.textContent ?? '').trim() === 'Clear' && !entry.disabled)
        if (button === undefined) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the Clear control in the editor')
      await saveEditor('Save')
      await openRateEditor()
      const cleared = await browser.evaluate<Record<string, string>>(`(() => {
        const value = field => {
          const input = document.querySelector('input[aria-label="' + field + ' USD for ' + ${JSON.stringify(modelId)} + '"]')
          return input === null ? '' : input.value
        }
        return { input: value('input'), output: value('output'), cacheRead: value('cacheRead'), cacheWrite: value('cacheWrite') }
      })()`)
      // Clear drops the manual list, so the row falls back to the reported
      // catalog rates — not to blank fields.
      expect(cleared, 'Clear restores the reported rates').toEqual(original)
      observed = JSON.stringify({ original, edited, saved, cleared, before: beforeModel?.pricing })
    })
  }, 180_000)

  it('publishes a rate card and bills it once the bundle activates', async () => {
    await recordCase('pricing:publish-cost', async () => {
      const beforeCatalog = await get('/admin/catalog')
      const beforeGeneration = Number(beforeCatalog?.generation ?? 0)
      const before = await settledCost(`E2E pricing before ${Date.now()}`)
      expect(before?.usage, 'the pre-publish provider usage block').toBeDefined()
      const beforeMicros = expectedMicros(before!.usage!, OLD_RATES)
      expect(before!.cost, 'the loaded rate prices the request exactly').toBe(beforeMicros)

      // Re-state the provider credential in this page session, then use the
      // rail (SPA navigation) so the provider workspace survives to Publish.
      await browser.gotoScreen('routing')
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = document.querySelector('button[aria-label="Edit e2e"]')
        if (button === null) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the e2e provider edit dialog')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#provider-credential-ref"))') ? true : undefined,
        'the provider credential reference field')
      await browser.fill('#provider-credential-ref', 'E2E_PRICE_KEY')
      await clickInDialog('Save')
      await clickInDialog('Close')
      await clickRail('pricing')
      await browser.waitForText('Model prices')
      await openRateEditor()
      await setRates(NEW_RATES)
      await saveEditor('Save')
      await browser.clickButton('Publish')
      await clickInDialog('Apply now')
      // GET /admin/catalog projects the loaded registry; the authored price
      // catalog is the separate generation that Publish moves.
      await until(async () => {
        const body = await admin(stack, '/admin/price-catalog', { session: seed.admin }).then(response => response.body)
        const item = (body?.items ?? []).find((entry: any) => entry?.modelId === modelId)
        return item?.lists?.USD?.rates?.input === NEW_RATES.input ? item : undefined
      }, 'the published rate in GET /admin/price-catalog')

      // Design §5.2: publishing the catalog does not itself reload the fleet.
      // The honest reading is that the next request still bills the loaded
      // generation until the bundle carrying the new section is activated.
      const pending = await settledCost(`E2E pricing pending ${Date.now()}`)
      expect(pending?.cost, 'publish alone does not move the loaded generation').toBe(
        expectedMicros(pending!.usage!, OLD_RATES))

      const activated = await admin(stack, '/admin/bundle/publish', {
        method: 'POST', session: seed.admin, body: { reason: 'e2e price activation' },
      })
      expect(activated.status, JSON.stringify(activated.body)).toBe(200)

      // The fleet reloads the signed section asynchronously: poll with real
      // traffic until the provider usage is billed at the published rate.
      let after = await settledCost(`E2E pricing after ${Date.now()}`)
      let polls = 1
      const expectedAfter = (row: NonNullable<typeof after>): number => expectedMicros(row.usage!, NEW_RATES)
      while (after !== undefined && after.cost !== expectedAfter(after) && polls < 30) {
        await new Promise(resolveWait => setTimeout(resolveWait, 500))
        after = await settledCost(`E2E pricing after ${Date.now()} ${polls}`)
        polls += 1
      }
      expect(after?.usage, 'the post-activation provider usage block').toBeDefined()

      const breakdown = await admin(stack, '/admin/usage/breakdown?window=1h', { session: seed.admin })
      expect(breakdown.status, JSON.stringify(breakdown.body)).toBe(200)
      const modelRow = (breakdown.body?.models ?? []).find((entry: any) => String(entry?.id ?? '').includes(modelId))

      const afterCatalog = await get('/admin/catalog')
      observed = JSON.stringify({
        generationBefore: beforeGeneration,
        generationAfter: Number(afterCatalog?.generation ?? 0),
        publishedRate: (afterCatalog?.models ?? []).find((entry: any) => entry?.id === modelId)?.pricing,
        before: { cost: before!.cost, usage: before!.usage, expected: beforeMicros },
        pending: { cost: pending!.cost, usage: pending!.usage },
        after: { cost: after!.cost, usage: after!.usage, expected: expectedAfter(after!), polls },
        activation: activated.body,
        breakdownRow: modelRow,
      })
      expect(after!.cost, `the same usage must bill the published rate after activation (${observed})`).toBe(expectedAfter(after!))
      expect(expectedAfter(after!)).toBeGreaterThan(beforeMicros)
      expect(Number(modelRow?.costMicros ?? 0), 'the breakdown names priced spend').toBeGreaterThan(0)
    })
  }, 180_000)
})
