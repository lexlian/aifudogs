// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey — Content safety (§11 `content-safety`, §12 journey 4,
 * §15.1 policy:write exception).
 *
 * There is no admin route for a custom `E2E_BLOCK_ME` rule, so the sentinel is
 * paired with a value the shipped `secret.openai-key` detector matches. The
 * policy edit, detector toggles and Save all happen in the rendered console;
 * the egress chain, catalog tally and data plane are independent witnesses.
 * Save is deliberately NOT UI-gated: the server's 403 is asserted separately.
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
const SENTINEL = 'E2E_BLOCK_ME sk-abcdefghijklmnopqrstuvwxyz'

type Row = Record<string, unknown>

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
let session!: AdminSession
let keyPlaintext = ''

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

async function policyApi(): Promise<Row> {
  const response = await admin(stack!, '/admin/guardrail', { session })
  expect(response.status, `guardrail GET: ${apiOf(response)}`).toBe(200)
  return response.body as Row
}

async function catalogApi(): Promise<Row> {
  const response = await admin(stack!, '/admin/catalog', { session })
  expect(response.status, `catalog: ${apiOf(response)}`).toBe(200)
  return response.body as Row
}

async function chatModel(key: string): Promise<string> {
  const response = await fetch(`${stack!.gateway}/v1/models`, {
    headers: { authorization: `Bearer ${key}` },
  })
  if (response.ok) {
    const body = await response.json() as { data?: readonly { id?: string }[] }
    const id = body.data?.[0]?.id
    if (typeof id === 'string' && id.length > 0) return id
  }
  return config.upstream.model
}

async function chat(prompt: string): Promise<TrafficResult> {
  return await sendChat(stack!, keyPlaintext, {
    model: await chatModel(keyPlaintext),
    prompt,
    maxTokens: 32,
  })
}

async function savePolicy(page: BrowserDriver): Promise<void> {
  // The success chip is short-lived: invalidating ['guardrail-policy'] rekeys
  // the form and remounts it. The durable witness is the stored policy.
  const before = JSON.stringify((await policyApi())['policy'])
  await clickDom(page, 'form button[type="submit"]', 'Save policy')
  await until(async () => {
    const after = JSON.stringify((await policyApi())['policy'])
    return after === before ? undefined : true
  }, 'the guardrail policy to change after Save')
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

describe.skipIf(!enabled)('console E2E — content-safety', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env.AIFUDOGS_E2E_CONFIG!, 'utf8')) as E2EConfig
    expect(ALL_SCREENS).toContain('content-safety')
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

  it('edits category modes, detector state, reasoning/window controls and Save policy', async () => {
    await scenario('safety:editor-save', async () => {
      const catalog = await catalogApi()
      const rules = rowsOf(catalog['guardrailRules'])
      const categories = [...new Set(rules.map(rule => text(rule['category'])).filter(name => name.length > 0))]
      expect(categories, `no detector pack: ${apiOf({ status: 200, body: catalog, headers: new Headers() })}`).toContain('secret')
      expect(categories).toContain('pii')

      await browser!.gotoScreen('content-safety')
      await browser!.waitForText('Egress policy')
      await browser!.waitForText('Category modes')
      await browser!.waitForText('Detectors')
      await clickDom(browser!, 'button[role="tab"]', 'secret')
      const detectorRules = await browser!.evaluate<string>("document.querySelector('tbody[data-detector-category=\"secret\"]')?.textContent ?? ''")
      expect(detectorRules, `the secret detector pack is empty: ${detectorRules}`).toContain('secret.openai-key')

      await browser!.select('#guardrailMode', 'block')
      await browser!.select('#guardrailReasoning', 'monitor')
      await browser!.fill('#guardrailWindow', '2048')
      await browser!.select('select[aria-label="Mode for secret"]', 'block')
      await clickDom(browser!, 'button[aria-label="Disable pii"]')
      await until(async () => await browser!.evaluate<boolean>(`
        document.querySelector('tr[data-category="pii"]')?.getAttribute('data-enabled') === 'false'
      `) || undefined, 'the disabled pii row')
      await savePolicy(browser!)

      const saved = (await until(async () => {
        const body = (await policyApi())['policy'] as Row | undefined
        return body !== undefined && text(body['windowSize']) === '2048' ? body : undefined
      }, 'the saved guardrail policy')) as Row
      expect(text(saved['mode'])).toBe('block')
      expect(text((saved['categories'] as Row | undefined)?.['secret'])).toBe('block')
      expect(saved['categories'], `disabled pii was still saved: ${brief(saved['categories'])}`).not.toHaveProperty('pii')
      expect(text((saved['reasoning'] as Row | undefined)?.['mode'])).toBe('monitor')

      // After invalidation the editor re-seeds from the detector pack, so the
      // omitted pii key is visible again as an enabled row at the saved default.
      await until(async () => await browser!.evaluate<boolean>(`
        document.querySelector('tr[data-category="pii"]')?.getAttribute('data-enabled') === 'true'
      `) || undefined, 'the re-seeded enabled pii row')
      expect(text((saved['categories'] as Row)['secret'])).toBe('block')
      return `pack categories ${brief(categories)}; mode=block, secret=block, pii disabled then re-seeded, windowSize=2048; policy ${brief(saved)}`
    })
  }, 150_000)

  it('sends the sentinel, inspects egress/Overview, clears the rule and recovers', async () => {
    await scenario('safety:block-egress-overview-recovery', async () => {
      const stored = (await policyApi())['policy'] as Row
      expect(text((stored['categories'] as Row | undefined)?.['secret'])).toBe('block')
      // The guardrail write publishes a deploymentConfig with applyClass
      // "restart"; restart the owned stack so the live data plane enforces
      // what the policy screen already shows.
      await stack!.restart()
      const sent = await chat(SENTINEL)

      // The detector fires regardless of whether the policy reached the data
      // plane; that half of the journey must be proved independently.
      const page = await until(async () => {
        const response = await admin(stack!, '/admin/egress?surface=egressGuard', { session })
        if (response.status !== 200) return undefined
        const entries = rowsOf((response.body as Row | undefined)?.['entries'])
        const match = entries.find(entry => rowsOf((entry['guardrail'] as Row | undefined)?.['hits'])
          .some(hit => text(hit['ruleId']) === 'secret.openai-key'))
        return match === undefined ? undefined : { response, match }
      }, 'an egress record naming secret.openai-key')
      const guardrail = (page.match['guardrail'] ?? {}) as Row
      expect(text(guardrail['surface'])).toBe('egressGuard')
      expect(text(guardrail['action'])).toBe(sent.status === 403 ? 'block' : 'allow')
      expect(text(page.match['status'])).toBe(sent.status === 403 ? 'blocked' : 'monitored')

      await browser!.gotoScreen('overview')
      await browser!.waitForText('Guardrails')
      const overview = await browser!.bodyText()
      const tally = (await catalogApi())['guardrails'] as Row | null
      let tile = ''
      if (tally === null) {
        expect(overview).toContain('No guardrail decisions yet')
        tile = 'No guardrail decisions yet'
      } else {
        tile = await browser!.evaluate<string>(`(() => {
          const terms = [...document.querySelectorAll('dt')]
          const term = terms.find(node => (node.textContent ?? '').trim() === 'Blocked')
          return term?.nextElementSibling?.textContent?.trim() ?? ''
        })()`)
        expect(Number(tile)).toBe(Number(tally['blocked'] ?? 0))
      }

      // "Remove the rule" in this deployment means turning the category off —
      // there is no custom-rule editor or admin route.
      await browser!.gotoScreen('content-safety')
      await browser!.waitForText('Category modes')
      await browser!.select('select[aria-label="Mode for secret"]', 'off')
      await savePolicy(browser!)
      const cleared = (await until(async () => {
        const body = (await policyApi())['policy'] as Row | undefined
        return body !== undefined && text((body['categories'] as Row | undefined)?.['secret']) === 'off' ? body : undefined
      }, 'the secret category set to off')) as Row

      await stack!.restart()
      const recovered = await chat(SENTINEL)
      expect(recovered.status, `clearing the rule did not recover traffic: ${trafficOf(recovered)}`).toBe(200)
      expect(sent.status, `sentinel ${trafficOf(sent)}; egress action ${text(guardrail['action'])}; tile ${tile}; cleared ${trafficOf(recovered)}`).toBe(403)
      return `sent ${trafficOf(sent)}; egress seq ${text(page.match['seq'])} action ${text(guardrail['action'])}; tile ${tile}; after secret=off ${trafficOf(recovered)}; policy ${brief(cleared)}`
    })
  }, 180_000)

  it('enforces policy:write on PUT /admin/guardrail and hides the editor from a viewer', async () => {
    await scenario('safety:policy-write-server-gate', async () => {
      const token = await viewerToken('e2e-safety-viewer')
      const before = await policyApi()
      const attempted: Row = { mode: 'block', categories: { secret: 'block' } }
      const denied = await admin(stack!, '/admin/guardrail', {
        method: 'PUT', token, body: attempted,
      })
      expect(denied.status, `viewer guardrail PUT: ${apiOf(denied)}`).toBe(403)
      expect(await policyApi()).toEqual(before)

      const viewer = await launchBrowser(config, stack!.base)
      try {
        await viewer.signIn(await viewerToken('e2e-safety-viewer-ui'))
        await viewer.gotoScreen('content-safety')
        const screen = await viewer.bodyText()
        const save = await viewer.evaluate<{ text: string; disabled: boolean } | null>(`(() => {
          const button = [...document.querySelectorAll('form button[type="submit"]')]
            .find(node => node.getClientRects().length > 0 && (node.textContent ?? '').includes('Save policy'))
          return button === undefined ? null : { text: button.textContent.trim(), disabled: button.disabled }
        })()`)
        expect(await policyApi(), 'a viewer browser changed the policy').toEqual(before)
        // No shipped role carries policy:read without policy:write, so the
        // screen's read gate hides the editor. The "button offered" half of
        // §15.1 is not stageable; assert the honest named refusal instead.
        expect(screen, `viewer saw the editor: ${screen.slice(0, 700)}`).toContain('policy:read')
        expect(save, 'the viewer has no Save control').toBeNull()
        return `viewer PUT ${apiOf(denied)}; editor hidden by policy:read; policy unchanged ${brief(before)}`
      } finally {
        await viewer.close()
      }
    })
  }, 150_000)
})
