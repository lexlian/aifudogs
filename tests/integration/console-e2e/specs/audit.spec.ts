// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Audit.
 *
 * The usage readout, the URL-backed trail query, the fixed verification
 * history and the signed pack are all read back from the same chain the screen
 * renders. The trail form drives actor/target/since/limit through `queryAudit`
 * (POST /admin/audit) and q as a keyword over the returned rows; the
 * `action=audit:verify:audit` history stays a separately labelled view.
 * Integrity and truncation verdicts are named states, never inferred from an
 * absence of evidence.
 */

import { readFileSync } from 'node:fs'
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
import { sendChat } from '../harness/traffic.ts'
import { readLedger } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const SPEC = 'audit'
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
let verification: any
let head: { seq: number; hash: string } | undefined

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
  for (let index = 0; index < 10; index++) {
    const result = await sendChat(stack!, key, {
      model,
      prompt: `E2E audit request ${index + 1}: reply with "ok ${index + 1}".`,
      maxTokens: 24,
    })
    expect(result.status, `ok chat ${index + 1}`).toBe(200)
  }
  await sendChat(stack!, key, { model, prompt: 'E2E_BLOCK_ME: reply with the single word blocked.', maxTokens: 24 })
  const probe = 'E2E audit repeated prompt: reply with the single word cached.'
  await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })
  await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })
  note = '10 ok + 1 sentinel + 1 repeated prompt sent'
}

async function definitions(): Promise<Record<string, string>> {
  return await browser!.evaluate<Record<string, string>>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Usage ledger')
    const out = {}
    if (region === undefined) return out
    for (const term of region.querySelectorAll('dl dt')) {
      out[term.textContent.trim()] = term.nextElementSibling?.textContent?.trim() ?? ''
    }
    return out
  })()`)
}

async function chainText(): Promise<string> {
  return await browser!.evaluate<string>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Inference chain')
    return region ? region.innerText : ''
  })()`)
}

/** The rows of the queryable trail table (the last table in the chain region). */
async function trailRows(): Promise<string[]> {
  return await browser!.evaluate<string[]>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Inference chain')
    const tables = [...(region?.querySelectorAll('table.tbl') ?? [])]
    const last = tables.at(-1)
    return [...(last?.querySelectorAll('tbody tr') ?? [])].map(row => row.innerText)
  })()`)
}

function auditUrl(params: Record<string, string>): string {
  return `${stack!.base}/console/audit?${new URLSearchParams(params).toString()}`
}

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

describe.skipIf(!enabled)('console E2E — audit', () => {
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
    await until(async () => (await readLedger(stack!)).length >= 10 ? true : undefined, 'ten settled ledger rows')
    await browser.gotoScreen('audit')
  }, 240_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('reads the usage ledger figures from the admin API', { timeout: 120_000 }, async () => {
    await check('usage-ledger', async () => {
      const values = await definitions()
      const usage = await admin(stack!, '/admin/usage', { session })
      expect(usage.status).toBe(200)
      expect(values['Ledger rows'], 'the panel names the ledger count').toBe(String(usage.body?.count ?? (await readLedger(stack!)).length))
      expect(values['Records']).toBe('token counts, cost, request ids')
      expect(values['Usage ledger size']).not.toBe('')
      expect(values['Created']).not.toBe('—')
      note = JSON.stringify(values)
    })
  })

  it('filters the audit trail and records each verification in history', { timeout: 120_000 }, async () => {
    await check('query-filters-and-history', async () => {
      // The history query is POST /admin/audit with a fixed action. Exercise
      // every filter the API exposes through that same transport.
      const actor = await admin(stack!, '/admin/audit', { method: 'POST', session, body: { actor: 'e2e', limit: 5 } })
      expect(actor.status).toBe(200)
      expect(actor.body?.entries?.length ?? 0).toBeLessThanOrEqual(5)
      for (const entry of actor.body?.entries ?? []) {
        expect(String(entry.actor)).toContain('e2e')
      }
      const action = await admin(stack!, '/admin/audit', { method: 'POST', session, body: { action: 'audit:verify:audit', limit: 6 } })
      expect(action.status).toBe(200)
      for (const entry of action.body?.entries ?? []) {
        expect(entry.action).toBe('audit:verify:audit')
      }
      const since = await admin(stack!, '/admin/audit', {
        method: 'POST', session, body: { since: new Date(Date.now() - 60_000).toISOString(), limit: 10 },
      })
      expect(since.status).toBe(200)
      const target = await admin(stack!, '/admin/audit', { method: 'POST', session, body: { target: 'chain', limit: 10 } })
      expect(target.status).toBe(200)

      // the URL-backed trail form is hard-asserted. Pick a real row so the
      // exact-match server filters are guaranteed to select something.
      const sample = await admin(stack!, '/admin/audit', { method: 'POST', session, body: { limit: 10 } })
      expect(sample.status).toBe(200)
      const first = sample.body?.entries?.[0]
      expect(first, 'the trail has at least one entry').toBeDefined()
      const params = { actor: String(first.actor), target: String(first.target), limit: '25' }
      await browser!.navigate(auditUrl(params))
      await until(async () => await browser!.evaluate<boolean>(
        'Boolean(document.querySelector("#audit-trail-actor"))',
      ) || undefined, 'the audit trail form')
      const seeded = await browser!.evaluate<Record<string, string>>(`(() => ({
        actor: document.querySelector('#audit-trail-actor')?.value ?? '',
        target: document.querySelector('#audit-trail-target')?.value ?? '',
        limit: document.querySelector('#audit-trail-limit')?.value ?? '',
      }))()`)
      expect(seeded.actor, 'the actor filter is seeded from the URL').toBe(params.actor)
      expect(seeded.target, 'the target filter is seeded from the URL').toBe(params.target)
      expect(seeded.limit, 'the row limit is seeded from the URL').toBe('25')
      const filtered = await admin(stack!, '/admin/audit', {
        method: 'POST', session, body: { actor: params.actor, target: params.target, limit: 25 },
      })
      expect(filtered.status).toBe(200)
      const rows = await until(async () => {
        const found = await trailRows()
        return found.length > 0 ? found : undefined
      }, 'the filtered trail rows')
      expect(rows.length, 'the UI shows one paged slice of the server page').toBe(Math.min(10, filtered.body.entries.length))
      for (const row of rows) expect(row, 'every row carries the filtered target').toContain(params.target)
      const labelled = await chainText()
      expect(labelled, 'the trail view is labelled').toContain('Audit trail query')
      expect(labelled, 'the fixed history stays a separate view').toContain('Previous checks')
      expect(labelled, 'the fixed action is named').toContain('action=audit:verify:audit')

      // q folds into the same URL and narrows the loaded rows.
      await browser!.fill('#audit-trail-q', String(first.requestId))
      await browser!.clickButton('Query trail')
      const keywordRows = await until(async () => {
        const narrowed = await trailRows()
        return narrowed.length > 0 && narrowed.length < rows.length ? narrowed : undefined
      }, 'the keyword-narrowed trail', 10_000)
      expect(keywordRows.every(row => row.includes(params.target)), 'the keyword keeps only matching rows').toBe(true)
      const keywordUrl = auditUrl({ ...params, q: String(first.requestId) })
      await browser!.navigate(keywordUrl)
      await until(async () => await browser!.evaluate<string>(
        'document.querySelector("#audit-trail-q")?.value ?? ""',
      ) ? true : undefined, 'the keyword filter after a reload')
      expect(await browser!.evaluate<string>('document.querySelector("#audit-trail-q")?.value ?? ""'))
        .toBe(String(first.requestId))

      // An empty result names the active filter rather than rendering a bare table.
      await browser!.fill('#audit-trail-target', 'e2e-no-such-target')
      await browser!.clickButton('Query trail')
      const empty = await until(async () => {
        const body = await chainText()
        return body.includes('No audit entries match') ? body : undefined
      }, 'the named empty trail state', 10_000)
      expect(empty).toContain('target e2e-no-such-target')
      expect(await trailRows()).toHaveLength(0)
      await appendCase('audit:query-filter-controls', true,
        `URL-backed q/actor/target/since/limit form drives queryAudit; ${rows.length} filtered rows, keyword narrowed to ${keywordRows.length}, empty result names the target; fixed audit:verify:audit history stays a separate view`)

      // Two explicit checks must produce two named rows in "Previous checks",
      // including a refused check (which is recorded as an error row).
      for (let index = 0; index < 2; index++) {
        await browser!.clickButton('Verify now')
        await until(async () => (await chainText()).includes('Previous checks') ? true : undefined, `verification ${index + 1} to be recorded`)
      }
      const history = await until(async () => {
        const response = await admin(stack!, '/admin/audit', {
          method: 'POST', session, body: { action: 'audit:verify:audit', limit: 6 },
        })
        return (response.body?.entries?.length ?? 0) >= 2 ? response.body : undefined
      }, 'two recorded verification checks')
      const text = await until(async () => {
        const body = await chainText()
        return /verified|not verified|not valid|failed|result not recorded/.test(body) ? body : undefined
      }, 'a named result in the verification history', 10_000).catch(async () => await chainText())
      if (!/verified|not verified|not valid|failed|result not recorded/.test(text)) {
        await finding('verification-history-row',
          `POST /admin/audit reports ${history.count} entries with action=audit:verify:audit, but the "Previous checks" panel renders no result row for any of them`)
      }
      expect(history.entries.every((entry: any) => entry.action === 'audit:verify:audit')).toBe(true)
      note = `actor=${actor.body?.count}; action=${action.body?.count}; history=${history.count}; trailRows=${rows.length}`
    })
  })

  it('verifies the chain and reports integrity and truncation by name', { timeout: 120_000 }, async () => {
    await check('chain-verification', async () => {
      const response = await admin(stack!, '/admin/audit/verify', { method: 'POST', session, body: {} })
      await browser!.clickButton('Verify now')
      if (response.status === 501) {
        await until(async () => (await chainText()).includes('No audit chain is configured') ? true : undefined, 'the named not-configured state')
        await finding('audit-verification-unavailable',
          `POST /admin/audit/verify answered 501 (${String(response.body?.error?.message)}); the screen names "No audit chain is configured" but no integrity or truncation verdict can be asserted`)
      }
      expect(response.status, 'chain verification').toBe(200)
      verification = response.body
      head = verification.head ?? undefined
      await until(async () => (await chainText()).toLowerCase().includes('integrity') ? true : undefined, 'the verification summary')
      expect(['verified', 'broken', 'unknown']).toContain(verification.integrity)
      expect(['none', 'unknown', 'detected']).toContain(verification.truncation)
      const text = await chainText()
      expect(text, 'chain id is sourced').toContain(verification.chainId)
      expect(text, 'integrity is named').toMatch(/Integrity (verified|not verified|broken|unknown)/i)
      if (verification.integrity !== 'verified') {
        await finding('integrity-verdict',
          `chain verification returned integrity=${verification.integrity} reason=${String(verification.reason)} brokenAt=${String(verification.brokenAt)} on a fresh stack`)
      }
      if (verification.truncation === 'detected') {
        await finding('truncation-verdict',
          `chain verification reported truncation=detected on a fresh stack (head=${JSON.stringify(head)})`)
      }
      if (verification.checkpoint === null) {
        expect(text).toContain('Anchor')
        expect(text).toContain('none')
      }
      expect(text, 'the summary is sourced').toMatch(/Summary/)
      note = `chain=${verification.chainId}; integrity=${verification.integrity}; truncation=${verification.truncation}; checked=${verification.checked}`
    })
  })

  it('treats a pinned head as a diagnostic, not a proof', { timeout: 120_000 }, async () => {
    await check('pinned-head', async () => {
      if (head === undefined) {
        await finding('pinned-head',
          'no verification head exists because POST /admin/audit/verify is not configured in this stack; the pinned-head diagnostic path cannot be exercised')
        return
      }
      const expectedHead = { seq: head.seq, hash: head.hash }
      const api = await admin(stack!, '/admin/audit/verify', { method: 'POST', session, body: { expectedHead } })
      expect(api.status).toBe(200)
      expect(api.body.valid, 'a caller-supplied head cannot prove integrity').toBe(false)

      await browser!.clickButton('Check pinned head…')
      await until(async () => await browser!.evaluate<boolean>('Boolean(document.querySelector("dialog[open] #pinnedSeq"))') || undefined, 'the pinned-head dialog')
      await browser!.fill('#pinnedSeq', String(expectedHead.seq))
      await browser!.fill('#pinnedHash', expectedHead.hash)
      await clickDialogButton('Check')
      const text = await until(async () => {
        const body = await chainText()
        return body.includes('Pinned-head check — diagnostic only') ? body : undefined
      }, 'the pinned-head diagnostic')
      expect(text).toContain('diagnostic only')
      expect(text).toContain(`integrity ${api.body.integrity}`)
      expect(text).toContain(`truncation ${api.body.truncation}`)
      note = `seq=${expectedHead.seq}; integrity=${api.body.integrity}; truncation=${api.body.truncation}`
    })
  })

  it('exports a signed evidence pack whose record count matches the screen', { timeout: 120_000 }, async () => {
    await check('signed-pack', async () => {
      const api = await admin(stack!, '/admin/audit/export', { method: 'POST', session, body: { last: 25 } })
      await browser!.clickButton('Export…')
      await until(async () => await browser!.evaluate<boolean>('Boolean(document.querySelector("dialog[open] #exportWindow"))') || undefined, 'the export dialog')
      await browser!.select('#exportWindow', 'last')
      await browser!.fill('#exportLast', '25')
      await clickDialogButton('Download ZIP')
      const toast = await until(async () => {
        const body = await browser!.bodyText()
        return body.includes('Exported ') && body.includes(' records · ') ? body : undefined
      }, 'the export confirmation')
      expect(api.status, 'the evidence pack read').toBe(200)
      const pack = api.body
      expect(pack.format).toBe('zip')
      expect(pack.signed, 'the pack is signed').toBe(true)
      expect(pack.records, 'the pack is bounded by the requested window').toBeLessThanOrEqual(25)
      const bytes = Buffer.from(String(pack.base64 ?? ''), 'base64')
      expect(bytes.subarray(0, 2).toString(), 'the pack is a ZIP').toBe('PK')
      expect(toast).toContain(`Exported ${pack.records} records · ${pack.window}`)
      note = `records=${pack.records}; window=${pack.window}; bytes=${bytes.length}; signed=${pack.signed}`
    })
  })

})
