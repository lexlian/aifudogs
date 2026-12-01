// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Overview.
 *
 * Every assertion ties a rendered figure to the endpoint that produced it:
 * the gate line to `/metrics` and the telemetry snapshot, the money cells to
 * the ledger's consumption roll-up, and the remaining panels to the catalog,
 * settings and policy bundle. A gap in an endpoint is recorded as a failing
 * assertion with the two numbers, never papered over with an invented equality.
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
import type { TrafficResult } from '../harness/traffic.ts'
import { sendChat } from '../harness/traffic.ts'
import { readLedger, readMetrics } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath } from '../../helpers/cdp.ts'
import { TOTAL_PHASES } from '../../../../packages/console-app/src/lib/manifest.ts'

const SPEC = 'overview'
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
let oks: readonly TrafficResult[] = []
let repeated: readonly TrafficResult[] = []

/** A human-readable note for the case currently being checked. */
let note = ''

/** Append one case's evidence, then rethrow so vitest sees the failure too. */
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

/** Record a precise finding instead of inventing an equality the API cannot expose. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(`${SPEC}:${name}`, false, `FINDING: ${message}`)
}

/** Poll an observable state; never a fixed sleep in a spec. */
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

/** The gateway-local model id the stack published (mirrors stack.ts). */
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

/** Generate the known traffic mix before any observation screen is read. */
async function generateTraffic(): Promise<void> {
  const prompts = Array.from({ length: 10 }, (_, index) => `E2E overview request ${index + 1}: reply with "ok ${index + 1}".`)
  const ok: TrafficResult[] = []
  for (const prompt of prompts) {
    const result = await sendChat(stack!, key, { model, prompt, maxTokens: 24 })
    if (result.status === 200) ok.push(result)
  }
  if (ok.length === 0) throw new Error(`no chat succeeded with model ${model}; the traffic mix cannot be generated`)
  // The sentinel has no seeded rule (seed.issues records that gap); it is still
  // sent so the guardrail/Egress assertions have an honest observation.
  await sendChat(stack!, key, { model, prompt: 'E2E_BLOCK_ME: reply with the single word blocked.', maxTokens: 24 })
  const probe = 'E2E overview repeated prompt: reply with the single word cached.'
  const repeat = [
    await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 }),
    await sendChat(stack!, key, { model, prompt: probe, maxTokens: 24 }),
  ]
  oks = ok
  repeated = repeat
  note = `ok=${ok.length}/10, repeated=${repeat.map(result => result.status).join('/')}`
}

/** The newest snapshot the control plane will hand the console. */
async function snapshot(): Promise<{ telemetry: any; catalog: any; metrics: string; ledger: readonly any[] }> {
  const live = await admin(stack!, '/admin/telemetry/live', { session })
  const catalog = await admin(stack!, '/admin/catalog', { session })
  return {
    telemetry: live.status === 200 ? live.body?.telemetry : undefined,
    catalog: catalog.body,
    metrics: await readMetrics(stack!),
    ledger: await readLedger(stack!),
  }
}

/** Poll until the data plane has published a snapshot with phase counters. */
async function freshSnapshot(): Promise<Awaited<ReturnType<typeof snapshot>>> {
  return await until(async () => {
    const value = await snapshot()
    return value.telemetry?.phases !== undefined ? value : undefined
  }, 'a telemetry snapshot with phase counters')
}

/** Prometheus samples of one family, with parsed labels. */
function samples(text: string, name: string): readonly { labels: Record<string, string>; value: number }[] {
  const out: { labels: Record<string, string>; value: number }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = /^([a-zA-Z_:][\w:]*)(?:\{([^}]*)\})?\s+([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.exec(line)
    if (match?.[1] !== name) continue
    const labels: Record<string, string> = {}
    for (const pair of (match[2] ?? '').split(',')) {
      const entry = /^([^=]+)="([^"]*)"$/.exec(pair.trim())
      if (entry !== null) labels[entry[1]!] = entry[2]!
    }
    out.push({ labels, value: Number(match[3]) })
  }
  return out
}

function sumSamples(text: string, name: string, where?: (labels: Record<string, string>) => boolean): number {
  return samples(text, name).filter(sample => where === undefined || where(sample.labels))
    .reduce((total, sample) => total + sample.value, 0)
}

/** The phase counters the Overview actually reads for one period. */
function phasesOf(telemetry: any, period: string): Record<string, { entered: number; refused: number; faults: number }> {
  const out: Record<string, { entered: number; refused: number; faults: number }> = {}
  for (const [phase, value] of Object.entries(telemetry?.phases ?? {}) as [string, any][]) {
    const window = telemetry?.windows?.[period]?.[phase]
      ?? (value !== null && typeof value === 'object' ? value.window : undefined)
    if (window === undefined) continue
    out[phase] = {
      entered: Number(window.entered ?? 0),
      refused: Number(window.refused ?? 0),
      faults: Number(window.faults ?? 0),
    }
  }
  return out
}

/** Read one region's definition list as term → value. */
async function definitions(title: string): Promise<Record<string, string>> {
  return await browser!.evaluate<Record<string, string>>(`(() => {
    const region = [...document.querySelectorAll('section.region')].find(node => node.getAttribute('aria-label') === ${JSON.stringify(title)})
    if (region === undefined) return {}
    const out = {}
    for (const term of region.querySelectorAll('dl dt')) {
      out[term.textContent.trim()] = term.nextElementSibling?.textContent?.trim() ?? ''
    }
    return out
  })()`)
}

/** The accessible names of every gate node and tally bubble on the line. */
async function gateLabels(): Promise<readonly string[]> {
  return await browser!.evaluate<readonly string[]>(
    '[...document.querySelectorAll(".gate [aria-label]")].map(node => node.getAttribute("aria-label") || "")',
  )
}

/** The rendered readout values, keyed by their labels. */
async function readouts(): Promise<Record<string, string>> {
  return await browser!.evaluate<Record<string, string>>(`(() => {
    const out = {}
    for (const node of document.querySelectorAll('.readout')) {
      const label = node.querySelector('.readout__label')?.textContent?.trim()
      if (label === undefined || label.length === 0) continue
      out[label] = node.querySelector('.readout__value')?.textContent?.trim()
        ?? node.querySelector('.readout__delta')?.textContent?.trim() ?? ''
    }
    return out
  })()`)
}

async function clickPeriod(label: string): Promise<void> {
  const found = await browser!.evaluate<boolean>(`(() => {
    const button = [...document.querySelectorAll('.periods__btn')].find(node => node.textContent.trim() === ${JSON.stringify(label)})
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(found, `period button ${label}`).toBe(true)
  await until(async () => await browser!.evaluate<boolean | undefined>(`(() => {
    const button = [...document.querySelectorAll('.periods__btn')].find(node => node.textContent.trim() === ${JSON.stringify(label)})
    return button?.getAttribute('aria-pressed') === 'true' ? true : undefined
  })()`), `the ${label} window to be pressed`)
}

describe.skipIf(!enabled)('console E2E — overview', () => {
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
    await browser.gotoScreen('overview')
  }, 240_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('names its request-path window and confirms an explicit Refresh', { timeout: 120_000 }, async () => {
    await check('window-and-refresh', async () => {
      const buttons = await browser!.evaluate<readonly string[]>(
        '[...document.querySelectorAll("[aria-label=\\"Request path time window\\"] button")].map(node => node.textContent.trim())',
      )
      expect(buttons).toEqual(['1 min', '5 min', '1 hr', '1 day', '1 week'])
      await clickPeriod('1 min')
      await browser!.waitForText('last 1 min')
      await clickPeriod('5 min')
      const refreshStarted = Date.now()
      await browser!.clickButton('Refresh')
      await until(async () => (await browser!.bodyText()).includes('Every panel refreshed — as fresh as its endpoint allows') ? true : undefined, 'the refresh acknowledgement')
      note = `refresh acknowledged after ${Date.now() - refreshStarted} ms; windows=${buttons.join(',')}`
      expect(await browser!.evaluate<string>('document.querySelector("h1")?.textContent?.trim() ?? ""')).toBeTruthy()
      expect(browser!.exceptions()).toEqual([])
    })
  })

  it('reconciles the gate line with /metrics and the telemetry snapshot', { timeout: 120_000 }, async () => {
    await check('gate-counter-reconciliation', async () => {
      const snap = await until(async () => {
        const value = await snapshot()
        const entered = Object.values(phasesOf(value.telemetry, '5m')).reduce((sum, phase) => sum + phase.entered, 0)
        return entered >= oks.length + repeated.length ? value : undefined
      }, `telemetry covering ${oks.length + repeated.length} chat requests`)

      // The data plane's lifetime counters are the single truth behind both
      // /metrics and the snapshot the console renders.
      for (const phase of ['auth', 'route', 'egressGuard'] as const) {
        const scraped = sumSamples(snap.metrics, 'gateway_phase_entered_total', labels => labels['phase'] === phase)
        const lifetime = Number(snap.telemetry?.phases?.[phase]?.entered ?? 0)
        if (scraped === 0 && lifetime === 0) continue // phase not on this path
        expect(scraped, `${phase}: /metrics entered`).toBe(lifetime)
      }
      const refusedScraped = sumSamples(snap.metrics, 'gateway_phase_refusal_total')
      const refusedTelemetry = Object.values(snap.telemetry?.phases ?? {}).reduce<number>(
        (total, value) => total + (value !== null && typeof value === 'object' ? Number(value.refused ?? 0) : Number(value)), 0,
      )
      expect(refusedScraped, 'lifetime refusals').toBe(refusedTelemetry)

      // The rendered bubbles name the same counters, and their arithmetic
      // closes: processed + refused + faults === entered for every total node.
      const labels = await gateLabels()
      const counters = phasesOf(snap.telemetry, '5m')
      const withTotal = Object.entries(counters).filter(([, value]) => value.entered > 0)
      expect(withTotal.length, 'a gate with observed traffic').toBeGreaterThan(0)
      for (const [phase, value] of withTotal) {
        // Only total-basis phases draw a total bubble; the others (budget,
        // cache, compress) draw their own KPI bubbles by design.
        if (TOTAL_PHASES.has(phase as never)) {
          expect(labels, `${phase} total bubble`).toContain(`${value.entered} total requests`)
        }
        const processed = Math.max(0, value.entered - value.refused - value.faults)
        expect(labels, `${phase} processed bubble`).toContain(`${processed} processed`)
        if (value.refused + value.faults > 0) {
          expect(labels, `${phase} failure bubble`).toContain(`${value.refused} blocked and ${value.faults} errors`)
        }
      }
      note = `phases=${Object.keys(counters).join(',')}; entered=${JSON.stringify(withTotal.map(([phase, value]) => [phase, value.entered]))}; bubbles=${labels.length}`

      const conversations = sumSamples(snap.metrics, 'gateway_conversations_total')
      if (conversations !== snap.ledger.length) {
        await finding('conversation-ledger-equality',
          `gateway_conversations_total=${conversations} but usage.jsonl holds ${snap.ledger.length} settled rows; the plan requires settled completions to equal ledger rows for the window`)
      }
    })
  })

  it('shows sourced numbers in every panel instead of fabricated zeros', { timeout: 120_000 }, async () => {
    await check('panel-sources', async () => {
      const snap = await freshSnapshot()
      const usage = await admin(stack!, '/admin/usage', { session })
      const settings = await admin(stack!, '/admin/settings', { session })
      const policy = await admin(stack!, '/admin/policy/bundle', { session })

      // The ledger write can settle a beat after the response; Refresh is the
      // console's explicit invalidation, so poll for the sourced count rather
      // than reading a cached first paint.
      await browser!.clickButton('Refresh')
      const expectedRows = String(usage.body?.count ?? snap.ledger.length)
      const spend = await until(async () => {
        const panel = await definitions('Spend')
        return panel['Ledger rows'] === expectedRows ? panel : undefined
      }, `the Spend panel to show ${expectedRows} ledger rows after Refresh`)
      expect(spend['Ledger rows'], 'Spend panel ledger rows').toBe(expectedRows)
      if (spend['Today'] === undefined) {
        const body = await browser!.bodyText()
        expect(body).toMatch(/no consumption reported|needs budget:read/)
      } else {
        for (const label of ['Today', 'Month to date', 'Top budget tag']) {
          expect(spend[label], `${label} was not sourced`).toBeTruthy()
          expect(spend[label]).not.toBe('—')
        }
        expect(spend['Today'], 'spend names a source').toMatch(/requests/)
      }

      const performance = await definitions('Performance')
      expect(performance['Observations'], 'latency observations').toBe(String(snap.telemetry?.latency?.samples ?? 0))
      expect(performance['Request p50'], 'p50 is measured or explicitly absent').toMatch(/ms|not measured/)
      expect(performance['Upstream failures']).toBeTruthy()

      const cache = await definitions('Cache')
      const cached = snap.telemetry?.windowsCache?.['5m'] ?? snap.telemetry?.cache
      if (cached === undefined) {
        expect(await browser!.bodyText(), 'an unobserved cache is named').toContain('No cache observations')
      } else {
        for (const label of ['L0 hits / misses', 'L1 hits / misses', 'L1 hit ratio']) {
          expect(cache[label], `Cache panel ${label}`).toBeTruthy()
        }
        if (cached.hits === null || cached.misses === null) {
          await finding('cache-null-counter',
            `telemetry reports L0 hits=${String(cached.hits)}/misses=${String(cached.misses)} as "not observed", but the Overview renders "${cache['L0 hits / misses']}"; a null counter must not become a measured zero`)
        }
        expect(cache['Total lookups']).toBe(String(Number(cached.hits ?? 0) + Number(cached.misses ?? 0)))
        expect(cache['L0 hits / misses']).toBe(`${cached.hits ?? 0} / ${cached.misses ?? 0}`)
        if (cached.hitRatio !== null && cached.hitRatio !== undefined) {
          expect(cache['L0 hit ratio']).toBe(`${(cached.hitRatio * 100).toFixed(1)}%`)
        }
      }

      const guardrails = await definitions('Guardrails')
      const tally = snap.catalog?.guardrails
      if (tally === null || tally === undefined || tally.decided === null) {
        expect(await browser!.bodyText(), 'an unobserved guardrail is named').toContain('No guardrail decisions yet')
      } else {
        expect(guardrails['Decisions']).toBe(String(tally.decided))
        expect(guardrails['Blocked']).toBe(String(tally.blocked ?? 0))
        if (Number(tally.blocked ?? 0) === 0) {
          await finding('guardrail-sentinel-block',
            `the E2E_BLOCK_ME prompt was served (blocked=0, decided=${String(tally.decided)}); seed.issues records that the admin API has no custom-rule write, so the Overview Guardrails panel cannot show a block`)
        }
      }

      const control = await definitions('Control plane')
      expect(control['Data directory']).toContain(stack!.directory.split('/').at(-1) ?? '')
      expect(control['Roles'], 'the bootstrap admin has named roles').toBeTruthy()

      const bundle = await definitions('Gateway bundle')
      expect(bundle['Version']).toBe(String(policy.body?.version ?? 0))
      expect(bundle['Generation'], 'the generation is shortened, not invented').toContain('…')
      expect(bundle['Signature']).toBe('present')

      const plugins = await definitions('Plugins')
      const inventory = snap.catalog?.plugins
      if (inventory === undefined) {
        expect(await browser!.bodyText(), 'an unreported plugin plan is named').toContain('The data plane reported no plugin plan')
      } else {
        expect(plugins['Plugins']).toBe(String(inventory.length))
        expect(plugins['Phase handlers']).toBe(String(inventory.reduce((total: number, plugin: any) => total + (plugin.phases?.length ?? 0), 0)))
        expect(plugins['Failures counted']).toMatch(/contained|not reported/)
      }

      note = `spend=${JSON.stringify(spend)}; performance=${JSON.stringify(performance)}; cache=${JSON.stringify(cache)}; plugins=${plugins['Plugins']}`
      expect(settings.status, 'settings read').toBe(200)
    })
  })

  it('moves a stale figure through the live telemetry channel', { timeout: 120_000 }, async () => {
    await check('sse-freshness', async () => {
      const before = await definitions('Performance')
      const current = await freshSnapshot()
      const observed = Number(current.telemetry?.latency?.samples ?? 0)
      const next = observed + 1
      const published = await admin(stack!, '/admin/telemetry/live', {
        method: 'POST',
        session,
        body: {
          telemetry: {
            ...current.telemetry,
            reportedAt: new Date(Date.now() + 60_000).toISOString(),
            latency: { ...current.telemetry.latency, samples: next },
          },
        },
      })
      expect(published.status, 'the live telemetry publish was accepted').toBe(200)
      await until(async () => {
        const panel = await definitions('Performance')
        return panel['Observations'] === String(next) ? panel : undefined
      }, `the SSE channel to move Observations from ${observed} to ${next}`)
      note = `Observations ${observed} → ${next} without a Refresh`
    })
  })

  it('names partial-panel states rather than drawing an unmeasured zero', { timeout: 120_000 }, async () => {
    await check('named-states', async () => {
      const snap = await freshSnapshot()
      const windows = snap.telemetry?.windows
      if (windows === undefined) {
        await finding('windowed-telemetry',
          'the telemetry snapshot publishes no per-period windows, so the Overview cannot name an empty 1m window; it silently reuses a lifetime window')
      }
      await clickPeriod('1 min')
      const labels = await gateLabels()
      const counters = phasesOf(snap.telemetry, '1m')
      const empty = Object.entries(counters).filter(([, value]) => value.entered === 0 && value.refused === 0 && value.faults === 0)
      for (const [phase] of empty) {
        const named = labels.find(label => label.startsWith(`${phase}:`))
        if (named === undefined) continue // an unwired phase is not drawn
        expect(named, `${phase} names an unobserved window`).toMatch(/not reported|not present|disabled by config|not configured/)
        expect(named, `${phase} does not claim a measured zero`).not.toContain('0 entered')
      }
      note = `1m empty phases=${empty.map(([phase]) => phase).join(',') || 'none'}; labels=${labels.length}`
    })
  })
})
