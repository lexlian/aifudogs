// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Cache.
 *
 * The screen's counters are read from the data plane's live telemetry and its
 * savings are an estimate over the settled spend in the same window. The spec
 * recomputes both from the API and compares the rendered values; a counter the
 * producer left null is named, never accepted as a measured zero.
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
import { readMetrics } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'

const SPEC = 'cache'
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
let telemetry: any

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
      prompt: `E2E cache request ${index + 1}: reply with "ok ${index + 1}".`,
      maxTokens: 24,
    })
    expect(result.status, `ok chat ${index + 1}`).toBe(200)
  }
  await sendChat(stack!, key, { model, prompt: 'E2E_BLOCK_ME: reply with the single word blocked.', maxTokens: 24 })
  // The L1 store write is deferred off the response path, so two back-to-back
  // probes can both miss. Poll the published metric instead of assuming the
  // first reply is already cached when the second lookup runs.
  const probe = 'E2E cache repeated prompt: reply with the single word cached.'
  let attempts = 0
  let hitSeen = false
  let usage = ''
  for (; attempts < 12 && !hitSeen; attempts++) {
    const reply = await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 })
    expect(reply.status, `cache probe ${attempts + 1}`).toBe(200)
    usage = JSON.stringify(reply.usage)
    hitSeen = /gateway_cache_l1_lookup_total\{result="hit"\} [1-9]\d*/.test(await readMetrics(stack!))
  }
  expect(hitSeen, 'the repeated prompt produced an observed L1 hit').toBe(true)
  note = `repeated prompt: ${attempts} probes, L1 hit=${hitSeen}; usage=${usage}`
}

async function readouts(): Promise<Record<string, string>> {
  return await browser!.evaluate<Record<string, string>>(`(() => {
    const out = {}
    for (const node of document.querySelectorAll('[data-testid="cache-stats"] .readout')) {
      const label = node.querySelector('.readout__label')?.textContent?.trim()
      if (label === undefined || label.length === 0) continue
      out[label] = node.querySelector('.readout__value')?.textContent?.trim() ?? ''
    }
    return out
  })()`)
}

async function clickPeriod(label: string): Promise<void> {
  const found = await browser!.evaluate<boolean>(`(() => {
    const group = document.querySelector('[aria-label="Cache time window"]')
    const button = group ? [...group.querySelectorAll('button')].find(node => node.textContent.trim() === ${JSON.stringify(label)}) : undefined
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(found, `Cache period button ${label}`).toBe(true)
}

/** Parse a formatted dollar amount back to integer micros. */
function dollarsToMicros(text: string, places: number): number {
  const match = /(-?[\d,]+(?:\.\d+)?)/.exec(text)
  if (match === null) throw new Error(`no amount in ${JSON.stringify(text)}`)
  const micros = Number(match[1]!.replace(/,/g, '')) * 1_000_000
  return places === 2 ? Math.round(micros / 100) * 100 : Math.round(micros)
}

function formatted(valueMicros: number, places: number): string {
  return (valueMicros / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places })
}

/**
 * Wait for a telemetry snapshot that includes the generated traffic.
 *
 * The data plane publishes live telemetry every 5 s, so the first snapshot can
 * legitimately be from before the traffic above. Requiring an observed L1 hit
 * is the handshake that the snapshot is fresh enough to assert against.
 */
async function freshTelemetry(): Promise<any> {
  return await until(async () => {
    const live = await admin(stack!, '/admin/telemetry/live', { session })
    const value = live.body?.telemetry
    if (value?.cache?.l1?.status !== 'observed') return undefined
    if (Number(value.cache.l1.hits ?? 0) < 1) return undefined
    return value
  }, 'a cache snapshot with an observed L1 hit', 30_000)
}

describe.skipIf(!enabled)('console E2E — cache', () => {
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
    telemetry = await freshTelemetry()
    await browser.gotoScreen('cache')
  }, 240_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('switches the cache time window and names its basis', { timeout: 120_000 }, async () => {
    await check('time-window', async () => {
      const body = await browser!.bodyText()
      expect(body).toContain('L0 / L1 cache')
      expect(body).toContain("Cache counters come from the data plane's live telemetry for the selected window.")
      if (telemetry.windowsCache?.['5m'] === undefined) {
        expect(body, 'a lifetime fallback is named').toContain('window not reported — showing lifetime counters')
      }
      await clickPeriod('1 hr')
      await until(async () => {
        const pressed = await browser!.evaluate<string | undefined>(`(() => {
          const group = document.querySelector('[aria-label="Cache time window"]')
          const button = group ? [...group.querySelectorAll('button')].find(node => node.getAttribute('aria-pressed') === 'true') : undefined
          return button?.textContent?.trim() === '1 hr' ? '1 hr' : undefined
        })()`)
        return pressed
      }, 'the 1 hr cache window')
      const hour = telemetry.windowsCache?.['1h']
      const values = await readouts()
      if (hour !== undefined && hour.hits !== null && hour.misses !== null) {
        expect(values['L0 lookups']).toBe(String(hour.hits + hour.misses))
      }
      await clickPeriod('5 min')
      note = `5m windowed=${telemetry.windowsCache?.['5m'] !== undefined}; 1h windowed=${hour !== undefined}`
    })
  })

  it('reconciles hits, misses and lookups with the telemetry snapshot', { timeout: 120_000 }, async () => {
    await check('hit-miss-arithmetic', async () => {
      const values = await readouts()
      const cached = telemetry.windowsCache?.['5m'] ?? telemetry.cache
      // L1 is always published, and the traffic above looked keys up. A
      // missing block or an absent status is no longer an acceptable state.
      expect(cached.l1, 'the L1 status block is present').toBeDefined()
      expect(cached.l1.status, 'L1 lookups were observed').toBe('observed')
      expect(cached.l1.hits, 'the repeated prompt produced an L1 hit').toBeGreaterThan(0)
      expect(cached.l1.misses, 'the first identical prompt produced an L1 miss').toBeGreaterThan(0)
      expect(values['L1 lookups'], 'L1 lookups = hits + misses').toBe(String(cached.l1.hits + cached.l1.misses))
      expect(values['L1 hits']).toBe(String(cached.l1.hits))

      // L0 is the provider prompt cache. The mock does not report cache-read
      // tokens, so an unobserved L0 is a named state, not a fabricated zero.
      if (cached.hits === null || cached.misses === null) {
        expect(cached.status, 'an unobserved L0 names its state').toBe('not-observed')
        expect(values['L0 lookups']).toBe('—')
      } else {
        expect(values['L0 lookups'], 'L0 lookups = hits + misses').toBe(String(cached.hits + cached.misses))
        expect(values['L0 hits']).toBe(String(cached.hits))
      }
      expect(values['L0 hit ratio']).toBe(cached.hitRatio === null || cached.hitRatio === undefined
        ? '—'
        : `${(cached.hitRatio * 100).toFixed(1)}%`)
      note = `L0 ${String(cached.hits)}/${String(cached.misses)} (${String(cached.status)}) ratio=${String(cached.hitRatio)}; L1 ${String(cached.l1.hits)}/${String(cached.l1.misses)} (${String(cached.l1.status)})`
    })
  })

  it('prices the savings estimate from the settled spend in the same window', { timeout: 120_000 }, async () => {
    await check('economics-estimate', async () => {
      const response = await admin(stack!, '/admin/usage/breakdown?window=5m', { session })
      expect(response.status).toBe(200)
      const models = response.body?.models ?? []
      const requests = models.reduce((sum: number, row: any) => sum + Number(row.requests ?? 0), 0)
      const cost = models.reduce((sum: number, row: any) => sum + Number(row.costMicros ?? 0), 0)
      expect(requests, 'settled requests in the window').toBeGreaterThan(0)
      const average = Math.round(cost / requests)
      const cached = telemetry.windowsCache?.['5m'] ?? telemetry.cache
      if (cached.hits === null || cached.misses === null) {
        // No cache observation means no saving can be estimated; naming "—"
        // is the correct state, not a fabricated zero.
        expect((await readouts())['Total saved (est.)']).toBe('—')
        note = `hits=${String(cached.hits)}; savings are not estimated without an observation`
        return
      }
      const l0Saved = Number(cached.hits ?? 0) * average
      const l1Saved = Number(cached.l1?.hits ?? 0) * average
      const values = await readouts()
      // The panel prints cents, so compare at the precision it actually shows.
      const cents = (micros: number): number => Math.round(micros / 100) * 100
      expect(dollarsToMicros(values['Saved — L0 (est.)'], 2), 'L0 saving = hits × average settled cost').toBe(cents(l0Saved))
      expect(dollarsToMicros(values['Saved — L1 gateway (est.)'], 2), 'L1 saving = hits × average settled cost').toBe(cents(l1Saved))
      expect(dollarsToMicros(values['Total saved (est.)'], 2)).toBe(cents(l0Saved + l1Saved))
      note = `hits=${String(cached.hits)}+${String(cached.l1?.hits)}; avg=${average}; saved=${l0Saved + l1Saved} micros`
    })
  })

  it('lints a volatile prompt prefix and pages the findings', { timeout: 120_000 }, async () => {
    await check('prefix-linter', async () => {
      expect(await browser!.bodyText()).toContain('No lint has run in this session.')
      const template = [
        'You are a helpful assistant.',
        'Current date: 2026-11-25',
        'Request id: req_e2e_abcdef012345',
        'Trace: 0a1b2c3d4e5f60718293a4b5',
        'Answer briefly.',
      ].join('\n')
      await browser!.fill('#cache-lint-text', template)
      await browser!.clickButton('Lint prefix')
      const api = await admin(stack!, '/admin/cache/lint', { method: 'POST', session, body: { text: template } })
      expect(api.status, 'the linter read').toBe(200)
      const findings = api.body?.findings ?? []
      expect(findings.length, 'the template carries volatile tokens').toBeGreaterThanOrEqual(3)
      await browser!.waitForText(`${findings.length} volatile token`)
      const table = await browser!.evaluate<string>(`(() => {
        const node = document.querySelector('[data-testid="cache-lint-findings"]')
        return node ? node.innerText : ''
      })()`)
      for (const finding of findings) {
        expect(table, `finding ${finding.kind}`).toContain(finding.kind)
      }
      note = `findings=${findings.map((entry: any) => entry.kind).join(',')}`
    })
  })

  it('advises on the rate card and gives a break-even', { timeout: 120_000 }, async () => {
    await check('economics-advisor', async () => {
      expect(await browser!.bodyText()).toContain('No advisor query has run in this session.')
      const catalog = await admin(stack!, '/admin/catalog', { session })
      const served = (catalog.body?.models ?? []).map((entry: any) => entry.id).filter((id: string) => typeof id === 'string')
      expect(served.length, 'a priced model is published').toBeGreaterThan(0)
      await browser!.fill('#cache-model-search', String(served[0]))
      const selectedModel = await until(async () => await browser!.evaluate<string | undefined>(`(() => {
        const select = document.querySelector('#cache-model')
        const selected = select?.value ?? ''
        return selected.length > 0 ? selected : undefined
      })()`), 'the model picker to select a published model')
      await browser!.fill('#cache-prefix-tokens', '10000')
      await browser!.fill('#cache-calls', '5')
      await browser!.clickButton('Advise')
      const api = await admin(stack!, `/admin/cache/economics?model=${encodeURIComponent(selectedModel)}&prefixTokens=10000&calls=5`, { session })
      expect(api.status, 'the advisor read').toBe(200)
      const answer = api.body
      const text = await browser!.evaluate<string>(`(() => document.querySelector('[data-testid="cache-advice"]')?.innerText ?? '')()`)
      if (answer.reason !== undefined) {
        expect(text).toContain('cannot pay off')
        expect(text).toContain(answer.reason)
      } else {
        expect(text, 'break-even is sourced').toContain(`${answer.breakEven.reads} read`)
        if (answer.noCacheMicros !== undefined) expect(text).toContain(formatted(answer.noCacheMicros, 4))
        if (answer.cachedMicros !== undefined) expect(text).toContain(formatted(answer.cachedMicros, 4))
        expect(text).toMatch(/pays|loses/)
      }
      note = `model=${String(served[0])}; breakEven=${JSON.stringify(answer.breakEven)}; reason=${String(answer.reason)}`
    })
  })

  it('names empty and unavailable states instead of guessing a number', { timeout: 120_000 }, async () => {
    await check('named-states', async () => {
      const body = await browser!.bodyText()
      for (const label of ['Prefix linter', 'Economics', 'Advise', 'Lint prefix']) {
        expect(body, `the ${label} control`).toContain(label)
      }
      // The bootstrap admin can run both computations, so the forbidden and
      // failure variants need a restricted session; the empty variants above
      // are the states this journey can prove without changing identity.
      await finding('cache-error-states',
        'the Cache screen renders forbidden/error states for a session without policy:read/price:read, but the E2E driver only signs in the bootstrap admin; those two named states are not exercised')
    })
  })
})
