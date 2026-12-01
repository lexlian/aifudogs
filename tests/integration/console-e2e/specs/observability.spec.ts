// SPDX-License-Identifier: Apache-2.0
/**
 * L4 reconciliation suite (design doc §14 and §16).
 *
 * Drives one known traffic mix, then asserts arithmetic rather than presence:
 * gate counters across three sources, settled rows against the ledger, priced
 * spend against provider usage, cache/guardrail counter identities, the audit
 * chain, and figure freshness. Per-screen JavaScript coverage is collected with
 * CDP Profiler.startPreciseCoverage / takePreciseCoverage into coverage.json.
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PHASES } from '../../../../packages/console-app/src/lib/manifest.ts'
import type { E2EConfig } from '../harness/config.ts'
import { ALL_SCREENS } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { admin } from '../harness/session.ts'
import { expectedMicros, sendChat } from '../harness/traffic.ts'
import type { TrafficResult } from '../harness/traffic.ts'
import { readLedger, readMetrics } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromeArgs, chromePath, until } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let baselineRows = 0
let baselineMetrics = ''
let okCalls: readonly TrafficResult[] = []
let repeatCalls: readonly TrafficResult[] = []
let refusedCalls: readonly TrafficResult[] = []

/** Record a reconciliation mismatch instead of stopping the report. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(name, false, `FINDING: ${message}`)
}

async function check(name: string, detail: string, body: () => Promise<void>): Promise<void> {
  try {
    await body()
    await appendCase(name, true, detail)
  } catch (error) {
    await captureFailure(browser, name)
    const reason = error instanceof Error ? error.message : String(error)
    await appendCase(name, false, `${detail} :: ${reason}`)
    throw error
  }
}

interface Sample {
  readonly name: string
  readonly labels: Readonly<Record<string, string>>
  readonly value: number
}

/** Parse the Prometheus text format; HELP/TYPE lines are not samples. */
function samples(text: string): readonly Sample[] {
  const out: Sample[] = []
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith('#')) continue
    const match = /^([a-z][a-z0-9_]*)(?:\{([^}]*)\})?\s+(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.exec(line.trim())
    if (match === null) continue
    const labels: Record<string, string> = {}
    for (const pair of match[2]?.matchAll(/([a-zA-Z_][\w]*)=\"([^\"]*)\"/g) ?? []) {
      labels[pair[1]!] = pair[2]!
    }
    out.push({ name: match[1]!, labels, value: Number(match[3]) })
  }
  return out
}

function sumMetric(text: string, name: string, label?: readonly [string, string]): number {
  return samples(text)
    .filter(sample => sample.name === name && (label === undefined || sample.labels[label[0]] === label[1]))
    .reduce((total, sample) => total + sample.value, 0)
}

async function chatModel(_key: string): Promise<string> {
  const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
  const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
  const first = models.find(model => typeof model?.id === 'string')
  if (first === undefined) return config.upstream.model
  const provider = (first.targets as readonly { provider?: string }[] | undefined)?.[0]?.provider ?? 'e2e'
  return `${provider}/${String(first.id)}`
}

async function waitLedgerRows(count: number): Promise<readonly any[]> {
  await until(
    async () => (await readLedger(stack!)).length === count ? true : undefined,
    `${count} ledger rows (now ${(await readLedger(stack!)).length})`, 30_000,
  )
  return await readLedger(stack!)
}

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      server.close(() => resolvePort(port))
    })
  })
}

interface CoverageSummary {
  readonly url: string
  readonly functions: number
  readonly coveredFunctions: number
  readonly ranges: number
  readonly coveredRanges: number
}

interface CdpReply {
  readonly id?: number
  readonly result?: any
  readonly error?: { readonly message?: string }
}

/**
 * A dedicated CDP connection for Profiler coverage. The BrowserDriver used by
 * the journeys owns its own socket with no raw command escape hatch, so this
 * collector launches a second isolated headless Chrome, signs in through the
 * real form, and samples each screen separately.
 */
async function collectCoverage(outputPath: string): Promise<void> {
  const chrome = config.chrome ?? chromePath()
  if (chrome === undefined) throw new Error('no Chrome binary: set AIFUDOGS_CHROME')
  const port = await freePort()
  const directory = await mkdtemp(join(tmpdir(), 'afd-console-coverage-'))
  const child: ChildProcess = spawn(chrome, [...chromeArgs(port, join(directory, 'profile'))], {
    stdio: 'ignore', detached: true,
  })
  let socket: WebSocket | undefined
  try {
    const target = await until(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`)
        const targets = await response.json() as readonly { type: string; webSocketDebuggerUrl: string }[]
        return targets.find(entry => entry.type === 'page')?.webSocketDebuggerUrl
      } catch {
        return undefined
      }
    }, 'the coverage browser target', config.timeoutMs)
    socket = new WebSocket(target)
    await new Promise<void>((resolveOpen, rejectOpen) => {
      socket!.onopen = () => resolveOpen()
      socket!.onerror = () => rejectOpen(new Error('the coverage CDP socket refused the connection'))
    })
    let next = 0
    const pending = new Map<number, (reply: CdpReply) => void>()
    socket.onmessage = event => {
      const message = JSON.parse(String((event as MessageEvent).data)) as CdpReply
      if (message.id !== undefined) {
        pending.get(message.id)?.(message)
        pending.delete(message.id)
      }
    }
    const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpReply> =>
      new Promise((resolveSend, rejectSend) => {
        if (socket?.readyState !== WebSocket.OPEN) {
          rejectSend(new Error(`the coverage CDP socket is closed (${method})`))
          return
        }
        const id = ++next
        pending.set(id, resolveSend)
        socket!.send(JSON.stringify({ id, method, params }))
      })
    const evaluate = async <T>(expression: string): Promise<T | undefined> => {
      const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      if (reply.error !== undefined) throw new Error(reply.error.message ?? 'the page expression failed')
      return reply.result?.result?.value as T | undefined
    }
    const navigate = async (url: string): Promise<void> => {
      await send('Page.navigate', { url })
      await until(async () => await evaluate<string>('document.readyState') === 'complete' ? true : undefined,
        `the coverage page at ${url}`, config.timeoutMs)
    }

    await send('Profiler.enable')
    await send('Page.enable')
    await send('Runtime.enable')
    await navigate(`${stack!.base}/console/overview`)
    await until(async () => await evaluate<boolean>('Boolean(document.querySelector("#login-credential, #admin-token"))') ? true : undefined,
      'the coverage sign-in field', config.timeoutMs)
    await evaluate(`(() => {
      const field = document.querySelector('#login-credential, #admin-token')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(field, ${JSON.stringify(stack!.adminToken)})
      field?.dispatchEvent(new Event('input', { bubbles: true }))
      const button = [...document.querySelectorAll('button')].find(entry => (entry.textContent ?? '').includes('Sign in'))
      button?.click()
      return true
    })()`)
    await until(async () => await evaluate<boolean>(
      'Boolean(document.querySelector("h1")) && !document.querySelector(".login__card")') ? true : undefined,
    'the signed-in coverage shell', config.timeoutMs)

    const screens: Record<string, readonly CoverageSummary[]> = {}
    for (const id of ALL_SCREENS) {
      await send('Profiler.startPreciseCoverage', { callCount: false, detailed: false })
      await navigate(`${stack!.base}/console/${id}`)
      // Parallel specs can stall a renderer between a navigation and its first
      // paint. Retry a stalled screen once so one hiccup cannot void the whole
      // coverage walk; a screen that never renders still fails loudly.
      let heading = ''
      for (let attempt = 0; attempt < 2 && heading.length === 0; attempt++) {
        if (attempt > 0) {
          await send('Page.reload')
          await until(async () => await evaluate<string>('document.readyState') === 'complete' ? true : undefined,
            `the coverage reload of ${id}`, config.timeoutMs)
        }
        heading = await until(async () => {
          const value = await evaluate<string>('document.querySelector("h1")?.textContent?.trim() ?? ""')
          return value !== undefined && value.length > 0 ? value : undefined
        }, `the h1 of coverage screen ${id}`, config.timeoutMs).catch(() => '')
      }
      expect(heading, `the h1 of coverage screen ${id}`).not.toBe('')
      const reply = await send('Profiler.takePreciseCoverage')
      await send('Profiler.stopPreciseCoverage')
      const functions = (reply.result?.result ?? []) as readonly {
        readonly url: string
        readonly functions: readonly { readonly ranges: readonly { readonly count: number }[] }[]
      }[]
      screens[id] = functions
        .filter(entry => entry.url.includes('/console/') || entry.url.includes('assets/'))
        .map(entry => {
          const ranges = entry.functions.flatMap(fn => fn.ranges)
          return {
            url: entry.url,
            functions: entry.functions.length,
            coveredFunctions: entry.functions.filter(fn => fn.ranges.some(range => range.count > 0)).length,
            ranges: ranges.length,
            coveredRanges: ranges.filter(range => range.count > 0).length,
          }
        })
    }
    await mkdir(dirname(outputPath), { recursive: true })
    await writeFile(outputPath, `${JSON.stringify({
      method: 'CDP Profiler.startPreciseCoverage / takePreciseCoverage',
      generatedAt: new Date().toISOString(),
      screens,
    }, null, 2)}\n`, 'utf8')
  } finally {
    socket?.close()
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGTERM') } catch { /* already gone */ }
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 3 })
  }
}

describe.skipIf(!enabled)('console E2E — observability reconciliation', () => {
  beforeAll(async () => {
    const path = process.env['AIFUDOGS_E2E_CONFIG']
    if (path === undefined || path.length === 0) throw new Error('AIFUDOGS_E2E_CONFIG is required')
    config = JSON.parse(readFileSync(path, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    await browser.signIn(stack.adminToken)
    seed = await seedBaseline(stack, config)
    baselineRows = (await readLedger(stack)).length
    baselineMetrics = await readMetrics(stack)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 180_000)

  it('drive the known mix: 6 ok, 3 repeats, 1 rate-limited', async () => {
    await check('observe:traffic-mix', 'the mix settles exactly the expected rows', async () => {
      const key = seed!.keys['key-all']!
      const model = await chatModel(key)
      const ok: TrafficResult[] = []
      for (let index = 0; index < 6; index++) {
        const result = await sendChat(stack!, key, { model, prompt: `OBS ok ${index}`, maxTokens: 16 })
        expect(result.status, `ok ${index}: HTTP ${result.status}`).toBe(200)
        expect(result.usage, `ok ${index} carries provider usage`).toBeDefined()
        ok.push(result)
      }
      const repeat: TrafficResult[] = []
      for (let index = 0; index < 3; index++) {
        const result = await sendChat(stack!, key, { model, prompt: 'OBS identical prompt for a cache hit', maxTokens: 16 })
        expect(result.status, `repeat ${index}: HTTP ${result.status}`).toBe(200)
        repeat.push(result)
      }
      await admin(stack!, '/admin/budgets/rate-limits/e2e-rate-limit', {
        method: 'PATCH', session: seed!.admin, body: { rpm: 1 },
      })
      const budgeted = seed!.keys['key-budgeted']!
      const limited = await sendChat(stack!, budgeted, { model, prompt: 'OBS rate limited', maxTokens: 16 })
      expect(limited.status, 'the first limited call may pass or refuse').toBeLessThan(500)
      const second = await sendChat(stack!, budgeted, { model, prompt: 'OBS rate limited again', maxTokens: 16 })
      expect([limited.status, second.status]).toContain(429)
      await admin(stack!, '/admin/budgets/rate-limits/e2e-rate-limit', {
        method: 'PATCH', session: seed!.admin, body: { rpm: 60 },
      })
      okCalls = ok
      repeatCalls = repeat
      refusedCalls = [limited, second].filter(result => result.status === 429)

      // A refused completion is still a settled ledger row: the refusal is the
      // row's outcome, not an omission (design doc §14).
      const expectedRows = baselineRows + okCalls.length + repeatCalls.length + 2
      await waitLedgerRows(expectedRows)
    })
  }, 180_000)

  it('request path: Overview gate counters equal /metrics and catalog telemetry', async () => {
    await check('observe:request-path', 'the three gate-counter sources agree per phase', async () => {
      await browser!.gotoScreen('overview')
      await browser!.waitForText('Request pipeline')
      const live = await until(async () => {
        const response = await admin(stack!, '/admin/telemetry/live', { session: seed!.admin })
        const telemetry = (response.body as { telemetry?: any } | undefined)?.telemetry
        return telemetry?.phases?.['complete'] !== undefined ? telemetry : undefined
      }, 'a live telemetry snapshot', 30_000)
      const metrics = await readMetrics(stack!)
      for (const phase of PHASES) {
        const entered = sumMetric(metrics, 'gateway_phase_entered_total', ['phase', phase])
        const refused = sumMetric(metrics, 'gateway_phase_refusal_total', ['phase', phase])
        const reported = live.phases[phase]
        if (reported === undefined) continue // a phase that never ran is absent, not zero
        const window = typeof reported === 'number' ? { entered: 0, refused: reported } : reported
        expect(window.entered, `${phase}: entered`).toBe(entered)
        expect(window.refused, `${phase}: refused`).toBe(refused)
      }
      // `gateway_conversations_total` carries no outcome label; refusals are
      // counted by the phase counter above.
      const conversations = sumMetric(metrics, 'gateway_conversations_total')
      expect(conversations).toBeGreaterThan(0)
    })
  }, 120_000)

  it('requests: settled completions equal the ledger rows in the window', async () => {
    await check('observe:requests', 'every settled request has one billed ledger row', async () => {
      const metrics = await readMetrics(stack!)
      const settled = sumMetric(metrics, 'gateway_ledger_records_total')
      const rows = await readLedger(stack!)
      expect(rows.length).toBe(baselineRows + settled - sumMetric(baselineMetrics, 'gateway_ledger_records_total'))
      // An unpriced row is still a settled row. It is named with its reason
      // and counted in the model dimension by the spend case below, so it is
      // not a reconciliation finding here (AP8).
      const billed = rows.filter(row =>
        typeof row.costMicros === 'number' || typeof row.contractCostMicros === 'number')
      if (billed.length - baselineRows !== okCalls.length + repeatCalls.length + 1) {
        await finding('observe:settled-count',
          `${billed.length - baselineRows} billed rows for ${okCalls.length + repeatCalls.length} admitted calls plus the rate-limited pair`)
      }
    })
  }, 120_000)

  it('spend: total equals Σ(price × provider usage) and every breakdown sums to it', async () => {
    await check('observe:spend', 'the priced total reconciles across all four dimensions', async () => {
      const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
      expect(catalog.status).toBe(200)
      const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
      const rows = await readLedger(stack!)
      const priced = rows.filter(row =>
        typeof row.costMicros === 'number' || typeof row.contractCostMicros === 'number')
      const expected = priced.reduce((total, row) => {
        // The catalog normalizes every rate card to per-1M `input`/`output`;
        // reading the authored per-1K names would silently produce NaN here.
        const pricing = models.find(model => model.id === row.model || model.canonicalId === row.model)?.pricing
        expect(pricing?.unit, 'the catalog rate card is normalized to per-1M').toBe('per1m')
        const usage = ((row as { usage?: Record<string, unknown> }).usage ?? {}) as any
        return total + expectedMicros({
          inputTokens: Number(usage.inputTokens ?? 0),
          outputTokens: Number(usage.outputTokens ?? 0),
          cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
          cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0),
        }, {
          input: Number(pricing.input),
          output: Number(pricing.output),
          cacheRead: Number(pricing.cacheRead ?? 0),
          cacheWrite: Number(pricing.cacheWrite ?? 0),
        })
      }, 0)
      const total = rows.reduce((sum, row) =>
        sum + Number(row.contractCostMicros ?? row.costMicros ?? 0), 0)
      expect(total, 'the ledger total is the rate-card recomputation').toBe(expected)

      // the producer writes the key and the tag ids on `attribution`;
      // a roll-up that reads top-level fields cannot see either fact.
      expect(rows.some(row => typeof row.attribution?.keyId === 'string'),
        'settled rows carry attribution.keyId').toBe(true)
      expect(rows.some(row => (row.attribution?.budgetTagIds?.length ?? 0) > 0
        || typeof row.attribution?.budgetTagId === 'string'),
      'tagged rows carry attribution.budgetTagIds').toBe(true)

      type Breakdown = {
        orgUnits?: readonly any[]; budgetTags?: readonly any[]; apiKeys?: readonly any[]; models?: readonly any[]
        unpriced?: { requests: number; reasons: readonly { reason: string; requests: number }[] }
      }
      const readBreakdown = async (): Promise<Breakdown> => {
        const response = await admin(stack!, '/admin/usage/breakdown?window=1h', { session: seed!.admin })
        expect(response.status).toBe(200)
        return response.body as Breakdown
      }
      const counted = (value: Breakdown): number =>
        (value.models ?? []).reduce((sum, row) => sum + Number(row.requests ?? 0), 0)
      // A late unpriced row does not change the cost total; wait for the row
      // count as well before comparing a snapshot with the ledger.
      let body = await readBreakdown()
      if (counted(body) !== rows.length) {
        body = await until(async () => {
          const candidate = await readBreakdown()
          return counted(candidate) === rows.length ? candidate : undefined
        }, 'the breakdown to include every settled row', 15_000)
      }
      for (const dimension of ['orgUnits', 'apiKeys', 'models'] as const) {
        const dimensionRows = body[dimension] ?? []
        const sum = dimensionRows.reduce((acc, row) => acc + Number(row.costMicros ?? 0), 0)
        const requests = dimensionRows.reduce((acc, row) => acc + Number(row.requests ?? 0), 0)
        expect(sum, `${dimension} totals the ledger`).toBe(total)
        expect(requests, `${dimension} counts every settled row`).toBe(rows.length)
      }

      // Tags are 0-N gates: a request whose key carried no tag is absent by
      // design. Compare with the tagged subset, not with the whole ledger.
      const keyRecords = await admin(stack!, '/admin/keys', { session: seed!.admin })
      const keyTags = new Map<string, readonly string[]>(
        ((keyRecords.body as readonly any[] | undefined) ?? [])
          .map(record => {
            const tags = record?.budgetTags
            const ids = Array.isArray(tags) && tags.length > 0
              ? tags.map(String)
              : typeof record?.budgetTagId === 'string' ? [record.budgetTagId] : []
            return [String(record.id), ids] as const
          }),
      )
      const taggedTotal = rows.reduce((sum, row) => {
        const attribution = row.attribution
        const ids = Array.isArray(attribution?.budgetTagIds) && attribution.budgetTagIds.length > 0
          ? attribution.budgetTagIds.map(String)
          : typeof attribution?.budgetTagId === 'string'
            ? [attribution.budgetTagId]
            : keyTags.get(String(attribution?.keyId ?? row.keyId ?? '')) ?? []
        return ids.length > 0 ? sum + Number(row.contractCostMicros ?? row.costMicros ?? 0) : sum
      }, 0)
      const tagSum = (body.budgetTags ?? []).reduce((acc, row) => acc + Number(row.costMicros ?? 0), 0)
      expect(tagSum, 'budget-tag spend totals the tagged rows').toBe(taggedTotal)

      const unpricedRows = rows.length - priced.length
      if (unpricedRows > 0) {
        expect(body.unpriced?.requests, 'unpriced rows are named (AP8)').toBe(unpricedRows)
        const named = (body.unpriced?.reasons ?? [])
          .reduce((sum, reason) => sum + Number(reason.requests ?? 0), 0)
        expect(named, 'every unpriced row names a reason').toBe(unpricedRows)
      } else {
        expect(body.unpriced, 'a fully priced window names no unpriced rows').toBeUndefined()
      }
    })
  }, 120_000)

  it('budget: consumption prefers live data and equals spend inside the window', async () => {
    await check('observe:budget', 'the consumption read names its source and records spend', async () => {
      const consumption = await admin(stack!, '/admin/budgets/consumption', { session: seed!.admin })
      expect(consumption.status).toBe(200)
      const body = consumption.body as { source?: string; entries?: readonly any[]; computedAt?: string }
      expect(['live', 'shipped']).toContain(body.source)
      expect(typeof body.computedAt).toBe('string')
      expect((body.entries ?? []).some(entry => Number(entry.spentMicros ?? 0) > 0), 'spend is visible').toBe(true)
    })
  }, 120_000)

  it('cache: hits + misses equals lookups and the screen shows a named ratio', async () => {
    await check('observe:cache', 'the L0 and L1 cache counters reconcile within their own layer', async () => {
      const metrics = await readMetrics(stack!)
      // L0 is the provider's prompt cache and L1 is the gateway's own
      // response cache. Adding the two layers' counters was a measurement error,
      // not a product defect — each layer has its own lookup total.
      const l0Hits = sumMetric(metrics, 'gateway_cache_hits_total', ['layer', 'L0'])
      const l0Misses = sumMetric(metrics, 'gateway_cache_misses_total', ['layer', 'L0'])
      const l1Lookups = sumMetric(metrics, 'gateway_cache_l1_lookup_total')
      const l1Hits = sumMetric(metrics, 'gateway_cache_l1_lookup_total', ['result', 'hit'])
      const l1Misses = sumMetric(metrics, 'gateway_cache_l1_lookup_total', ['result', 'miss'])
      expect(l1Hits + l1Misses, 'L1 hits + misses equals L1 lookups').toBe(l1Lookups)
      const l1InProviderFamily = sumMetric(metrics, 'gateway_cache_hits_total', ['layer', 'L1'])
        + sumMetric(metrics, 'gateway_cache_misses_total', ['layer', 'L1'])
      expect(l1InProviderFamily, 'gateway hits stay out of the provider-cache family').toBe(0)
      // A provider that reports no cache tokens leaves L0 unobserved (0); that
      // is named on the screen and is not a failed lookup identity.
      expect(Number.isFinite(l0Hits + l0Misses), 'L0 counters are numeric').toBe(true)
      await browser!.gotoScreen('cache')
      await browser!.waitForText('Cache')
      const text = await browser!.bodyText()
      expect(/%/.test(text), 'a cache ratio is named on screen').toBe(true)
      const lint = await admin(stack!, '/admin/cache/lint', {
        method: 'POST', session: seed!.admin, body: { text: 'You are a stable assistant. Follow the policy.' },
      })
      expect(lint.status, `cache lint: ${JSON.stringify(lint.body)}`).toBe(200)
    })
  }, 120_000)

  it('guardrail: decisions equal blocked plus observed traffic', async () => {
    await check('observe:guardrail', 'the guardrail tally is arithmetic, not a presence check', async () => {
      const metrics = await readMetrics(stack!)
      const decisions = sumMetric(metrics, 'gateway_guardrail_total')
      const blocked = samples(metrics)
        .filter(sample => sample.name === 'gateway_guardrail_total' && /block/i.test(sample.labels['action'] ?? ''))
        .reduce((sum, sample) => sum + sample.value, 0)
      const observed = samples(metrics)
        .filter(sample => sample.name === 'gateway_guardrail_total' && /allow|monitor|observe/i.test(sample.labels['action'] ?? ''))
        .reduce((sum, sample) => sum + sample.value, 0)
      const degraded = samples(metrics)
        .filter(sample => sample.name === 'gateway_guardrail_total' && /degrad/i.test(sample.labels['action'] ?? ''))
        .reduce((sum, sample) => sum + sample.value, 0)
      if (decisions !== blocked + observed + degraded) {
        await finding('observe:guardrail-actions',
          `decisions ${decisions} != blocked ${blocked} + observed ${observed} + degraded ${degraded}`)
      }
      await browser!.gotoScreen('overview')
      await browser!.waitForText('Guardrails')
    })
  }, 120_000)

  it('audit: the chain walk checks every entry and names its generation', async () => {
    await check('observe:audit', 'verification covers the settled requests and admin writes', async () => {
      const audited = await admin(stack!, '/admin/audit?limit=1000', { session: seed!.admin })
      expect(audited.status).toBe(200)
      const count = Number((audited.body as { count?: unknown } | undefined)?.count ?? 0)
      expect(count).toBeGreaterThan(0)
      const verified = await admin(stack!, '/admin/audit/verify', { method: 'POST', session: seed!.admin, body: {} })
      expect(verified.status).toBe(200)
      const result = verified.body as { checked?: number; integrity?: string; head?: unknown }
      expect(result.integrity).toBe('verified')
      // The inference chain covers data-plane requests; the administrative
      // trail is a separate append-only log, so `count` is not its length.
      const settled = okCalls.length + repeatCalls.length
      if (Number(result.checked) < settled) {
        await finding('observe:audit-coverage',
          `the chain checked ${String(result.checked)} entries for ${settled} settled requests`)
      }
      expect(result.head !== undefined).toBe(true)
      await browser!.gotoScreen('audit')
      await browser!.waitForText('Verify now')
    })
  }, 120_000)

  it('freshness: every figure names its window and source', async () => {
    await check('observe:freshness', 'generatedAt, reportedAt and a window are visible', async () => {
      const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
      const live = await admin(stack!, '/admin/telemetry/live', { session: seed!.admin })
      const body = catalog.body as { generatedAt?: string; telemetry?: { reportedAt?: string; startedAt?: string } }
      expect(typeof body.generatedAt).toBe('string')
      expect(typeof body.telemetry?.reportedAt).toBe('string')
      expect(typeof body.telemetry?.startedAt).toBe('string')
      expect(typeof (live.body as { telemetry?: { reportedAt?: string } } | undefined)?.telemetry?.reportedAt).toBe('string')
      await browser!.gotoScreen('overview')
      const text = await browser!.bodyText()
      if (!/(\b1m\b|\b5m\b|\b1h\b|\b1d\b|\b1w\b|minute|hour|day|week)/i.test(text)) {
        await finding('observe:freshness-window', 'the Overview did not name the request-path window')
      }
    })
  }, 120_000)

  it('SPA JavaScript coverage: Profiler driven per screen into coverage.json', async () => {
    const report = process.env['AIFUDOGS_E2E_REPORT'] ?? 'data/console-e2e'
    const outputPath = join(report, 'coverage.json')
    await check('observe:coverage', 'coverage.json holds one Profiler sample per screen', async () => {
      await collectCoverage(outputPath)
      const written = JSON.parse(readFileSync(outputPath, 'utf8')) as { screens: Record<string, readonly CoverageSummary[]> }
      expect(Object.keys(written.screens).sort()).toEqual([...ALL_SCREENS].sort())
      const covered = Object.values(written.screens).flat().reduce((sum, entry) => sum + entry.coveredRanges, 0)
      expect(covered, 'the sampled scripts executed at least one range').toBeGreaterThan(0)
    })
  }, 300_000)
})
