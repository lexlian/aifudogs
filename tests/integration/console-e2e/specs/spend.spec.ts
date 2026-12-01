// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Spend.
 *
 * The four breakdowns are dimension views over the same settled ledger rows:
 * each one that covers the traffic must close to the same total, and a dimension
 * with no rows must name its empty state instead of drawing a zero. A closed
 * month is then exported through all three renderers and every file's figures
 * are compared with the figures on the screen.
 */

import { readFileSync } from 'node:fs'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import type { AdminSession } from '../harness/session.ts'
import { admin } from '../harness/session.ts'
import type { TrafficResult } from '../harness/traffic.ts'
import { sendChat } from '../harness/traffic.ts'
import { readLedger } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const SPEC = 'spend'
const configPath = process.env['AIFUDOGS_E2E_CONFIG']
const config: E2EConfig | undefined = configPath === undefined
  ? undefined
  : JSON.parse(readFileSync(configPath, 'utf8')) as E2EConfig
const enabled = config !== undefined && process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let session: AdminSession | undefined
let key = ''
let model = ''
let ledger: readonly any[] = []
let statementId = ''
let statement: any
let period = ''

let note = ''

async function check(name: string, run: () => Promise<void> | void): Promise<void> {
  note = ''
  try {
    await run()
    await appendCase(`${SPEC}:${name}`, true, note || 'passed')
  } catch (error) {
    await captureFailure(browser, name)
    const message = error instanceof Error ? error.message : String(error)
    if (!message.includes('FINDING:')) {
      await appendCase(`${SPEC}:${name}`, false, `${note || 'assertion failed'} — ${message}`)
    }
    throw error
  }
}

async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(`${SPEC}:${name}`, false, `FINDING: ${message}`)
}

async function until<T>(read: () => Promise<T | undefined>, label: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read().catch(() => undefined)
    if (last !== undefined) return last
    await new Promise<void>(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for ${label} (last: ${JSON.stringify(last)})`)
}

function gatewayId(served: string): string {
  return served.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'chat'
}

/** The first model address the seeded key may actually call (see harness/seed.ts). */
async function chatModel(): Promise<string> {
  const response = await fetch(`${stack!.gateway}/v1/models`, {
    headers: { authorization: `Bearer ${key}` },
  })
  if (response.ok) {
    const body = await response.json() as { data?: readonly { id?: string }[] }
    const id = body.data?.find(entry => typeof entry.id === 'string' && entry.id.length > 0)?.id
    if (id !== undefined) return id
  }
  return gatewayId(config!.upstream.model)
}

async function generateTraffic(): Promise<void> {
  const statuses: number[] = []
  for (let index = 0; index < 10; index++) {
    const result = await sendChat(stack!, key, {
      model,
      prompt: `E2E spend request ${index + 1}: reply with "ok ${index + 1}".`,
      maxTokens: 24,
    })
    statuses.push(result.status)
  }
  await sendChat(stack!, key, { model, prompt: 'E2E_BLOCK_ME: reply with the single word blocked.', maxTokens: 24 })
  const probe = 'E2E spend repeated prompt: reply with the single word cached.'
  statuses.push((await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })).status)
  statuses.push((await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })).status)
  expect(statuses.filter(status => status === 200).length, 'the known ok traffic').toBeGreaterThanOrEqual(10)
  note = `statuses=${statuses.join(',')}`
}

/** Sum the billed amount of every row in one dimension. */
function dimensionTotal(rows: readonly any[] | undefined): { micros: number; requests: number; tokens: number } {
  return (rows ?? []).reduce((total, row) => ({
    micros: total.micros + Number(row.costMicros ?? 0),
    requests: total.requests + Number(row.requests ?? 0),
    tokens: total.tokens + Number(row.inputTokens ?? 0) + Number(row.outputTokens ?? 0),
  }), { micros: 0, requests: 0, tokens: 0 })
}

/** The ledger's own billed total, from the provider usage block (AP3). */
function ledgerTotal(): number {
  return ledger.reduce((sum, row) => sum + Number(row.contractCostMicros ?? row.costMicros ?? 0), 0)
}

/** The calendar month of an instant, by the same IANA rule the close uses. */
function monthOf(instant: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit',
  }).formatToParts(new Date(instant))
  const value = (type: string): string => parts.find(part => part.type === type)?.value ?? ''
  return `${value('year')}-${value('month')}`
}

/**
 * The rows a statement actually closed, in its month and timezone.
 *
 * The statement reads a month window; a live `usage/breakdown?window=5m` is a
 * different row set. Comparing the two directly is a measurement error, so the
 * reconciliation filters the ledger by the statement's own period (Wave 0).
 */
function rowsInStatement(statement: any, rows: readonly any[] = ledger): readonly any[] {
  const timezone = typeof statement.timezone === 'string' ? statement.timezone : 'UTC'
  return rows.filter(row =>
    typeof row.completedAt === 'string' && monthOf(row.completedAt, timezone) === statement.period)
}

/** The tag ids an admitted key carried at issuance, including the old alias. */
function keyTagIds(record: any): readonly string[] {
  const tags = record?.budgetTags
  if (Array.isArray(tags) && tags.length > 0) return tags.map(String)
  return typeof record?.budgetTagId === 'string' ? [record.budgetTagId] : []
}

async function breakdown(window: string): Promise<any> {
  const response = await admin(stack!, `/admin/usage/breakdown?window=${encodeURIComponent(window)}`, { session })
  expect(response.status, 'the breakdown read').toBe(200)
  return response.body
}

async function clickPeriod(label: string): Promise<void> {
  const found = await browser!.evaluate<boolean>(`(() => {
    const button = [...document.querySelectorAll('.periods__btn')].find(node => node.textContent.trim() === ${JSON.stringify(label)})
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(found, `period button ${label}`).toBe(true)
}

/** Click a button inside the currently open dialog, not the page behind it. */
async function clickDialogButton(text: string): Promise<void> {
  const found = await browser!.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return false
    const button = [...dialog.querySelectorAll('button')].find(node => node.textContent.trim().includes(${JSON.stringify(text)}) && !node.disabled)
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(found, `dialog button ${text}`).toBe(true)
}

/** Parse a decimal amount ( dollars, six-decimal FOCUS, or grouped ) to micros. */
function microsOf(text: string, decimals: number): number {
  const match = /(-?[\d,]+(?:\.\d+)?)/.exec(text)
  if (match === null) throw new Error(`no amount in ${JSON.stringify(text)}`)
  return Math.round(Number(match[1]!.replace(/,/g, '')) * 10 ** decimals)
}

/** Inflate a PDF's streams so its text operators are searchable. */
function pdfText(bytes: Buffer): string {
  const raw = bytes.toString('latin1')
  let text = raw
  const streams = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  for (let match = streams.exec(raw); match !== null; match = streams.exec(raw)) {
    const body = Buffer.from(match[1]!, 'latin1')
    for (const inflate of [inflateSync, inflateRawSync]) {
      try {
        // PDFKit draws text as hex-encoded TJ arrays, not literal strings.
        const inflated = inflate(body).toString('latin1')
        // Drop TJ kerning numbers and concatenate the hex-encoded glyph runs.
        const decoded = inflated.replace(/\[([^\]]*)\]\s*TJ/g, (_all: string, run: string) =>
          [...run.matchAll(/<([0-9a-fA-F]+)>/g)]
            .map(hex => Buffer.from(hex[1]!, 'hex').toString('latin1'))
            .join(''),
        )
        text += `\n${decoded}`
        break
      } catch {
        // Try the other zlib wrapper; a raw stream is not necessarily zlib.
      }
    }
  }
  return text
}

/** Read the XML parts of an XLSX (a ZIP) without adding a dependency. */
function xlsxText(bytes: Buffer): string {
  const parts: string[] = []
  const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) return ''
  const count = bytes.readUInt16LE(eocd + 10)
  let at = bytes.readUInt32LE(eocd + 16)
  for (let index = 0; index < count && at + 46 <= bytes.length; index++) {
    if (bytes.readUInt32LE(at) !== 0x02014b50) break
    const method = bytes.readUInt16LE(at + 10)
    const size = bytes.readUInt32LE(at + 20)
    const nameLength = bytes.readUInt16LE(at + 28)
    const extraLength = bytes.readUInt16LE(at + 30)
    const commentLength = bytes.readUInt16LE(at + 32)
    const local = bytes.readUInt32LE(at + 42)
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    if (local + 30 <= bytes.length) {
      const dataStart = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
      let data = bytes.subarray(dataStart, dataStart + size)
      if (method === 8) {
        try { data = inflateRawSync(data) } catch { /* a stored entry needs no inflate */ }
      }
      if (name.endsWith('.xml') || name.endsWith('.rels')) parts.push(data.toString('utf8'))
    }
    at += 46 + nameLength + extraLength + commentLength
  }
  return parts.join('\n')
}

describe.skipIf(!enabled)('console E2E — spend', () => {
  beforeAll(async () => {
    expect(config, 'AIFUDOGS_E2E_CONFIG was not readable').toBeDefined()
    stack = await startStack(config!)
    browser = await launchBrowser(config!, stack.base)
    await browser.signIn(stack.adminToken)
    seed = await seedBaseline(stack, config!)
    session = seed.admin
    key = seed.keys['key-all'] ?? Object.values(seed.keys)[0] ?? ''
    expect(key, 'a key was seeded').not.toBe('')
    model = await chatModel()
    await generateTraffic()
    ledger = await until(async () => {
      const rows = await readLedger(stack!)
      return rows.length >= 10 ? rows : undefined
    }, 'at least ten settled ledger rows')
    period = `${new Date().getUTCFullYear()}-${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`
    await browser.gotoScreen('spend')
  }, 240_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('switches the Actual spend window and names its source', { timeout: 120_000 }, async () => {
    await check('window-switch', async () => {
      expect(await browser!.bodyText()).toContain('Actual spend')
      const footer = await browser!.evaluate<string>(`(() => {
        const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Actual spend')
        return region?.querySelector('.region__foot')?.textContent ?? ''
      })()`)
      expect(footer).toContain('window 5m')
      expect(footer).toContain('settled ledger rows only')
      await clickPeriod('1 hr')
      await until(async () => {
        const text = await browser!.evaluate<string>(`(() => {
          const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Actual spend')
          return region?.querySelector('.region__foot')?.textContent ?? ''
        })()`)
        return text.includes('window 1h') ? text : undefined
      }, 'the 1h breakdown to arrive')
      const api = await breakdown('1h')
      expect(api.window).toBe('1h')
      await clickPeriod('5 min')
      note = `5m → 1h → 5m; api.computedAt=${api.computedAt}`
    })
  })

  it('closes each breakdown dimension to the same settled total', { timeout: 120_000 }, async () => {
    await check('four-breakdowns', async () => {
      // Ten ok calls, one refused completion and two repeated prompts all
      // settle a row. Wait for every row before comparing with a snapshot:
      // an unpriced row arriving late leaves the cost total unchanged and
      // would otherwise make a count check flaky.
      const rows = await until(async () => {
        const current = await readLedger(stack!)
        return current.length >= 13 ? current : undefined
      }, 'all 13 settled traffic rows', 30_000)
      const total = rows.reduce((sum, row) => sum + Number(row.contractCostMicros ?? row.costMicros ?? 0), 0)
      // The ledger write can settle after the roll-up's computedAt; poll for
      // the settled window rather than failing on the first snapshot.
      const data = await until(async () => {
        const candidate = await breakdown('5m')
        const models = dimensionTotal(candidate.models)
        return models.micros === total && models.requests === rows.length ? candidate : undefined
      }, `the 5m breakdown to include all ${rows.length} settled rows and ${total} micros`, 15_000)
      const keys = dimensionTotal(data.apiKeys)
      const models = dimensionTotal(data.models)
      const tags = dimensionTotal(data.budgetTags)
      expect(data.window).toBe('5m')
      expect(models.micros, 'model dimension totals the ledger').toBe(total)
      // a settled row with no model (or no price) is still one request.
      expect(models.requests, 'every settled row is counted in the model dimension').toBe(rows.length)
      // the producer writes attribution.keyId, never a top-level keyId.
      expect(data.apiKeys.length, 'the API-key dimension is populated').toBeGreaterThan(0)
      expect(keys.micros, 'the API-key dimension totals the ledger').toBe(total)
      expect(keys.requests, 'the API-key dimension covers the settled rows').toBe(rows.length)

      // budget tags are 0-N gates. Only rows whose key carried a tag can
      // appear in this dimension; an untagged key is legitimately absent.
      const keyRecords = await admin(stack!, '/admin/keys', { session })
      const keyTags = new Map<string, readonly string[]>(
        ((keyRecords.body as readonly any[] | undefined) ?? [])
          .map(record => [String(record.id), keyTagIds(record)] as const),
      )
      const taggedTotal = rows.reduce((sum, row) => {
        const attribution = row.attribution
        const settled = Array.isArray(attribution?.budgetTagIds) && attribution.budgetTagIds.length > 0
          ? attribution.budgetTagIds.map(String)
          : typeof attribution?.budgetTagId === 'string'
            ? [attribution.budgetTagId]
            : keyTags.get(String(attribution?.keyId ?? row.keyId ?? '')) ?? []
        return settled.length > 0
          ? sum + Number(row.contractCostMicros ?? row.costMicros ?? 0)
          : sum
      }, 0)
      expect(tags.micros, 'budget-tag spend equals the tagged rows').toBe(taggedTotal)
      if (data.unpriced !== undefined) {
        expect(data.unpriced.requests, 'unpriced rows are named, not billed as zero').toBeGreaterThan(0)
        const named = (data.unpriced.reasons as readonly any[])
          .reduce((sum, reason) => sum + Number(reason.requests ?? 0), 0)
        expect(named, 'every unpriced row names a reason').toBe(data.unpriced.requests)
      }

      const body = await browser!.bodyText()
      const dimensions: readonly [string, string][] = [
        ['Org unit spend', 'No org unit spend in this window'],
        ['Budget tag spend', 'No budget tag spend in this window'],
        ['API key spend', ''],
        ['Model spend', ''],
      ]
      for (const [title, empty] of dimensions) {
        expect(body, `${title} section`).toContain(title)
        const dimensionRows = data[title === 'Org unit spend' ? 'orgUnits' : title === 'Budget tag spend' ? 'budgetTags' : title === 'API key spend' ? 'apiKeys' : 'models']
        if (dimensionRows.length === 0) expect(body, `${title} names its empty state`).toContain(empty)
      }
      note = `ledger=${total} micros; apiKeys=${keys.micros}; models=${models.micros}; requests=${keys.requests}`
    })
  })

  it('gates the Close period write on usage:write and produces a statement row', { timeout: 120_000 }, async () => {
    await check('close-period', async () => {
      const gate = await browser!.evaluate<string>(`(() => {
        const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim().includes('Close period'))
        return button?.getAttribute('title') ?? ''
      })()`)
      expect(gate, 'the bootstrap admin holds usage:write').toBe('Close a period')
      await browser!.clickButton('Close period')
      await until(async () => await browser!.evaluate<boolean>(
        'Boolean(document.querySelector("dialog[open] #period"))',
      ) || undefined, 'the Close period dialog')
      await browser!.fill('#period', period)
      await browser!.fill('#policyVersion', '1')
      await browser!.select('#policy', 'direct')
      await clickDialogButton('Close period')
      const listed = await until(async () => {
        const response = await admin(stack!, '/admin/chargeback/statements', { session })
        const rows = response.body as readonly any[]
        return rows?.some(row => row.period === period) ? rows : undefined
      }, `a statement for ${period}`)
      statementId = listed.find(row => row.period === period)!.id
      await browser!.waitForText(period)
      note = `statement=${statementId}; period=${period}`
    })
  })

  it('shows the statement detail with the closed totals', { timeout: 120_000 }, async () => {
    await check('statement-detail', async () => {
      await until(async () => await browser!.evaluate<boolean>(`(() =>
        [...document.querySelectorAll('tr.rowlink')].some(node => (node.getAttribute('aria-label') ?? '').includes(${JSON.stringify(period)}))
      )()`) || undefined, `the closed statement for ${period} to appear in the list`)
      const opened = await browser!.evaluate<boolean>(`(() => {
        const row = [...document.querySelectorAll('tr.rowlink')].find(node => (node.getAttribute('aria-label') ?? '').includes(${JSON.stringify(period)}))
        if (row === undefined) return false
        row.click()
        return true
      })()`)
      expect(opened, 'the statement row opens a drawer').toBe(true)
      await until(async () => await browser!.evaluate<boolean>(
        'Boolean(document.querySelector("dialog[open] .drawer__body"))',
      ) || undefined, 'the statement drawer')
      const response = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(statementId)}`, { session })
      expect(response.status).toBe(200)
      statement = response.body
      const text = await browser!.evaluate<string>('document.querySelector("dialog[open]")?.innerText ?? ""')
      expect(text).toContain(`Statement ${period}`)
      expect(text).toContain('Cost')
      expect(text).toContain(String(statement.totals.requests))
      expect(text).toContain('The export equals the screen')
      const lineSum = (statement.lines as readonly any[]).reduce((sum, line) => sum + Number(line.costMicros ?? 0), 0)
      expect(lineSum, 'statement lines sum to its total').toBe(statement.totals.costMicros)
      // Wave 0: compare the close with the rows in ITS month and timezone, not
      // with a live 5m snapshot that selects a different row set.
      const closedRows = rowsInStatement(statement, await readLedger(stack!))
      const settled = closedRows.reduce((sum, row) => sum + Number(row.contractCostMicros ?? row.costMicros ?? 0), 0)
      expect(statement.totals.costMicros, 'the statement totals the rows in its window').toBe(settled)
      expect(statement.totals.requests, 'the statement counts every row in its window').toBe(closedRows.length)
      note = `period=${period}; timezone=${String(statement.timezone)}; costMicros=${statement.totals.costMicros}; requests=${statement.totals.requests}; windowed ledger=${settled}/${closedRows.length}`
    })
  })

  it('exports FOCUS, XLSX and PDF with the screen figures', { timeout: 120_000 }, async () => {
    await check('exports-equal-screen', async () => {
      if (statementId.length === 0) {
        await finding('exports-equal-screen', 'no statement was closed, so there is no artefact to export')
      }
      const closed = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(statementId)}`, { session })
      expect(closed.status, 'the closed statement read').toBe(200)
      statement = closed.body
      const focus = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(statementId)}/focus`, { session })
      expect(focus.status, 'FOCUS export').toBe(200)
      const lines = String(focus.body?.csv ?? '').split(/\r?\n/).filter(line => line.length > 0)
      const header = lines[0]?.split(',') ?? []
      const billed = header.indexOf('BilledCost')
      expect(billed, 'FOCUS carries BilledCost').toBeGreaterThanOrEqual(0)
      const focusMicros = lines.slice(1).reduce((sum, line) => sum + microsOf(line.split(',')[billed] ?? '', 6), 0)
      expect(focusMicros, 'FOCUS CSV sums to the screen total').toBe(statement.totals.costMicros)

      const xlsx = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(statementId)}/xlsx`, { session })
      expect(xlsx.status, 'XLSX export').toBe(200)
      const xlsxBytes = Buffer.from(String(xlsx.body?.base64 ?? ''), 'base64')
      expect(xlsxBytes.subarray(0, 2).toString(), 'XLSX is a ZIP').toBe('PK')
      const workbook = xlsxText(xlsxBytes)
      expect(workbook, 'XLSX prints the closed total').toContain(`${(statement.totals.costMicros / 1_000_000).toFixed(6)}`)
      expect(workbook, 'XLSX prints the request count').toContain(`Requests: ${statement.totals.requests}`)

      const pdf = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(statementId)}/pdf`, { session })
      expect(pdf.status, 'PDF export').toBe(200)
      const pdfBytes = Buffer.from(String(pdf.body?.base64 ?? ''), 'base64')
      expect(pdfBytes.subarray(0, 5).toString(), 'PDF file signature').toBe('%PDF-')
      const document = pdfText(pdfBytes)
      expect(document, 'PDF prints the closed total').toContain(`${(statement.totals.costMicros / 1_000_000).toFixed(6)}`)
      expect(document, 'PDF prints the request count').toContain(`Requests: ${statement.totals.requests}`)

      // The operator must see the generation confirmation for each control.
      await clickDialogButton('FOCUS')
      await browser!.waitForText('FOCUS export generated from the closed statement')
      await clickDialogButton('XLSX')
      await browser!.waitForText('XLSX export generated from the closed statement')
      await clickDialogButton('PDF')
      await browser!.waitForText('PDF export generated from the closed statement')
      note = `focus=${focusMicros}; xlsx=${xlsxBytes.length}B; pdf=${pdfBytes.length}B; total=${statement.totals.costMicros}`
    })
  })
})
