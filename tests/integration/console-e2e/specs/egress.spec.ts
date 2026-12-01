// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Egress decisions.
 *
 * The screen is a search surface over the audit chain: no row is fetched until
 * a search runs. Every filter is exercised against the same admin search the
 * SPA calls, and the pager/detail figures are compared with the API page. The
 * blocked-prompt scenario is attempted honestly; when no rule can fire and the
 * deployment keeps only a digest, the gap is recorded rather than simulated.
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
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const SPEC = 'egress'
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
let keyId = ''
let model = ''
let since = ''
let upper = ''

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
  since = new Date(Date.now() - 5_000).toISOString()
  for (let index = 0; index < 10; index++) {
    const result = await sendChat(stack!, key, {
      model,
      prompt: `E2E egress request ${index + 1}: reply with "ok ${index + 1}".`,
      maxTokens: 24,
    })
    expect(result.status, `ok chat ${index + 1}`).toBe(200)
  }
  const sentinel = await sendChat(stack!, key, {
    model, prompt: 'E2E_BLOCK_ME: reply with the single word blocked.', maxTokens: 24,
  })
  const probe = 'E2E egress repeated prompt: reply with the single word cached.'
  await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })
  await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })
  upper = new Date(Date.now() + 5_000).toISOString()
  note = `sentinel status=${sentinel.status}; window ${since} → ${upper}`
}

async function searchApi(params: Record<string, string | number | boolean>): Promise<any> {
  const query = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [name, String(value)]),
  ).toString()
  const response = await admin(stack!, `/admin/egress?${query}`, { session })
  expect(response.status, `search ${query}`).toBe(200)
  return response.body
}

async function deepLink(params: Record<string, string | number | boolean>): Promise<void> {
  const query = new URLSearchParams(
    Object.entries(params).map(([name, value]) => [name, String(value)]),
  ).toString()
  await browser!.navigate(`${stack!.base}/console/egress?${query}`)
  await until(async () => {
    const body = await browser!.bodyText()
    return body.includes('Decision status:') && body.includes('Decisions') ? body : undefined
  }, `the egress search form for ?${query}`)
  await until(async () => await browser!.evaluate<boolean>(
    'Boolean(document.querySelector(\'section.region[aria-label="Decisions"]\'))',
  ) || undefined, `the decisions region for ?${query}`)
}

async function footer(): Promise<string> {
  return await browser!.evaluate<string>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
    return region?.querySelector('.region__foot')?.textContent ?? ''
  })()`)
}

async function waitFooter(fragment: string): Promise<void> {
  await until(async () => {
    const text = await footer()
    return text.includes(fragment) ? text : undefined
  }, `the footer showing "${fragment}"`, 10_000)
}

/** The "first - last of total" range lives in the pager, not in the region footer. */
async function pagerRange(): Promise<string> {
  return await browser!.evaluate<string>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
    return region?.querySelector('.pager__range')?.textContent ?? ''
  })()`)
}

async function waitPagerRange(fragment: string): Promise<void> {
  await until(async () => (await pagerRange()).includes(fragment) ? true : undefined,
    `the pager range "${fragment}"`, 10_000)
}

async function clickStatus(label: string): Promise<void> {
  const found = await browser!.evaluate<boolean>(`(() => {
    const group = document.querySelector('[aria-label="Status"]')
    const button = group ? [...group.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(label)}) : undefined
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(found, `status ${label}`).toBe(true)
}

describe.skipIf(!enabled)('console E2E — egress', () => {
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
    const keys = await admin(stack!, '/admin/keys', { session })
    keyId = (keys.body as readonly any[] ?? []).find(entry => entry.name === 'key-all')?.id ?? ''
    await browser.gotoScreen('egress')
  }, 240_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('starts with a named no-search state and finds traffic by full text', { timeout: 120_000 }, async () => {
    await check('full-text-search', async () => {
      const initial = await browser!.bodyText()
      expect(initial).toContain('No search has run')
      expect(initial).toContain('Nothing is loaded until you search')
      await browser!.fill('#egress-q', model)
      await browser!.clickButton('Search')
      await until(async () => {
        const text = await footer()
        return text.includes('matched') ? text : undefined
      }, 'the first decision page')
      const api = await searchApi({ q: model, limit: 10 })
      expect(api.entries.length, 'the UI shows every row the API returned').toBeGreaterThan(0)
      const text = await footer()
      expect(text).toContain(`${api.entries.length} shown · ${api.matched} matched · ${api.scanned} records scanned`)
      note = `matched=${api.matched}; scanned=${api.scanned}; shown=${api.entries.length}`
    })
  })

  it('filters by status, rule, surface, key, model, range, degraded and row count', { timeout: 120_000 }, async () => {
    await check('all-filters', async () => {
      const results: string[] = []
      const compare = async (params: Record<string, string | number | boolean>, label: string): Promise<any> => {
        const api = await searchApi(params)
        results.push(`${label}:${api.matched}`)
        return api
      }

      // Status is staged in the form, then submitted like an operator would.
      await deepLink({ q: model, limit: 10 })
      await browser!.waitForText('Decision status:')
      await clickStatus('Clean')
      await browser!.clickButton('Search')
      const clean = await compare({ q: model, status: 'clean', limit: 10 }, 'status')
      await until(async () => {
        const text = await footer()
        return text.includes(`${clean.matched} matched`) ? text : undefined
      }, 'the clean-status page')
      const rows = await browser!.evaluate<readonly string[]>(`(() => {
        const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
        return [...(region?.querySelectorAll('tbody tr') ?? [])].map(row => row.innerText)
      })()`)
      expect(rows.every(row => row.includes('clean'))).toBe(true)

      // The remaining filters are URL state; the screen seeds its form from
      // them, so a deep link exercises the same query path as a submit.
      const byModel = await compare({ model, limit: 10 }, 'model')
      await deepLink({ model, limit: 10 })
      await waitFooter(`${byModel.matched} matched`)

      if (keyId.length > 0) {
        const byKey = await compare({ key: keyId, limit: 10 }, 'key')
        await deepLink({ key: keyId, limit: 10 })
        // A blocked decision from the seeded custom rule can settle between
        // the API read and the screen read; re-read before asserting the count.
        await waitFooter(`${byKey.matched} matched`).catch(async () => {
          const fresh = await searchApi({ key: keyId, limit: 10 })
          await waitFooter(`${fresh.matched} matched`)
        })
      } else {
        await finding('key-filter', 'the seeded key-all row has no id in GET /admin/keys, so the key filter cannot be driven by identity')
      }

      for (const surface of ['egressGuard', 'streamChunk'] as const) {
        const bySurface = await compare({ surface, limit: 10 }, surface)
        await deepLink({ surface, limit: 10 })
        await waitFooter(`${bySurface.matched} matched`)
      }
      const byRule = await compare({ rule: 'e2e-no-such-rule', limit: 10 }, 'rule')
      await deepLink({ rule: 'e2e-no-such-rule', limit: 10 })
      await until(async () => (await browser!.bodyText()).includes('No decision matches') ? true : undefined, 'the named no-match state for an unknown rule')
      expect(byRule.matched).toBe(0)

      const byRange = await compare({ since, until: upper, limit: 10 }, 'range')
      await deepLink({ since, until: upper, limit: 10 })
      await waitFooter(`${byRange.matched} matched`)

      const degraded = await compare({ degraded: true, limit: 10 }, 'degraded')
      await deepLink({ degraded: true, limit: 10 })
      if (degraded.matched === 0) {
        // a matched=0 page is a named empty state, not the rows a previous
        // search left behind (the screen keeps the last page while it walks).
        const body = await until(async () => {
          const text = await browser!.bodyText()
          return text.includes('No decision matches') ? text : undefined
        }, 'the named no-match state for degraded-only', 15_000)
        expect(body, 'matched=0 names the empty state').toContain('No decision matches')
        const rows = await browser!.evaluate<number>(`(() => {
          const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
          return region?.querySelectorAll('tbody tr').length ?? -1
        })()`)
        expect(rows, 'no stale rows are shown for a matched=0 search').toBe(0)
        await waitFooter(`${degraded.matched} matched`)
        await appendCase('egress:degraded-no-match-state', true,
          'degraded=true returned matched=0 and the screen named "No decision matches" with no stale rows')
      } else await waitFooter(`${degraded.matched} matched`)

      const limited = await compare({ q: model, limit: 1 }, 'limit')
      await deepLink({ q: model, limit: 1 })
      await waitFooter(`1 shown · ${limited.matched} matched`)
      note = results.join(', ')
    })
  })

  it('pages a multi-row result without losing the match count', { timeout: 120_000 }, async () => {
    await check('paging', async () => {
      const api = await searchApi({ q: model, limit: 1 })
      expect(api.matched, 'more than one decision matched').toBeGreaterThan(1)
      await deepLink({ q: model, limit: 1 })
      const first = await browser!.evaluate<string>(`(() => {
        const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
        return region?.querySelector('tbody tr')?.innerText ?? ''
      })()`)
      await waitFooter(`${api.matched} matched`)
      await waitPagerRange(`1 - 1 of ${api.matched}`)
      await browser!.clickButton('Next')
      const second = await until(async () => {
        const text = await browser!.evaluate<string>(`(() => {
          const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
          return region?.querySelector('tbody tr')?.innerText ?? ''
        })()`)
        return text.length > 0 && text !== first ? text : undefined
      }, 'a different row on page two')
      await waitPagerRange(`2 - 2 of ${api.matched}`)
      await browser!.clickButton('Previous')
      await waitPagerRange(`1 - 1 of ${api.matched}`)
      note = `matched=${api.matched}; first=${first.slice(0, 60)}; second=${second.slice(0, 60)}`
    })
  })

  it('opens a record detail and names the blocked-prompt gap', { timeout: 120_000 }, async () => {
    await check('record-detail', async () => {
      const api = await searchApi({ q: model, limit: 10 })
      const entry = api.entries[0]
      expect(entry, 'a decision carries a chain sequence').toBeDefined()
      const opened = await browser!.evaluate<boolean>(`(() => {
        const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === 'Decisions')
        const button = region?.querySelector('tbody tr .rowbtn')
        if (!button) return false
        button.click()
        return true
      })()`)
      expect(opened, 'the decision opens a drawer').toBe(true)
      await until(async () => await browser!.evaluate<boolean>(
        'Boolean(document.querySelector("dialog[open] .drawer__body")?.textContent?.includes("Guardrail decision"))',
      ) || undefined, 'the loaded record drawer')
      const detail = await browser!.evaluate<string>('document.querySelector("dialog[open]")?.innerText ?? ""')
      const record = await admin(stack!, `/admin/egress/${String(entry.seq)}`, { session })
      expect(record.status).toBe(200)
      expect(detail).toContain(`#${String(entry.seq)}`)
      expect(detail).toContain('Guardrail decision')
      expect(detail).toContain('Record hash')
      expect(detail).toContain('Raw record')
      expect(detail).toContain(String(record.body?.chainId ?? api.chainId))
      expect(detail).toContain('Request text')

      const blocked = await searchApi({ limit: 50 })
      const hit = blocked.entries.find((row: any) =>
        JSON.stringify(row?.guardrail ?? {}).includes('e2e.block-me') && row?.status === 'blocked')
      expect(hit, 'the sentinel produced a blocked decision naming the custom rule').toBeDefined()
      note = `seq=${entry.seq}; chain=${api.chainId}; blockedSeq=${String(hit!.seq)}`
    })
  })

  it('names the no-match state after an unusable filter', { timeout: 120_000 }, async () => {
    await check('no-match-state', async () => {
      await deepLink({ q: 'e2e-this-request-does-not-exist', status: 'blocked', limit: 10 })
      const api = await searchApi({ q: 'e2e-this-request-does-not-exist', status: 'blocked', limit: 10 })
      expect(api.matched).toBe(0)
      const body = await browser!.bodyText()
      expect(body).toContain('No decision matches')
      await waitFooter(`${api.matched} matched`)
      expect(body).toContain(api.scanned > 0
        ? `The walk read ${api.scanned} records and none matched.`
        : 'The chain has no records in this range.')
      note = `matched=${api.matched}; scanned=${api.scanned}`
    })
  })
})
