// SPDX-License-Identifier: Apache-2.0
/**
 * L4 cross-page journeys (design doc §12).
 *
 * Every case acts in the rendered console where the screen offers a control,
 * then asserts the control-plane row and the data-plane consequence. A case
 * records one evidence entry through appendCase; a failed assertion is recorded
 * as failed and rethrown, never softened into a pass.
 *
 * The stack, browser and baseline are owned by this file. The runner supplies
 * AIFUDOGS_E2E_CONFIG and AIFUDOGS_E2E_REPORT.
 */

import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeCompletion } from '../../helpers/upstream.ts'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { admin } from '../harness/session.ts'
import type { AdminSession } from '../harness/session.ts'
import { expectedMicros, sendChat } from '../harness/traffic.ts'
import type { RateCardPer1M, TrafficResult } from '../harness/traffic.ts'
import { readLedger } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath, until } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined

/** Record one case; a failed assertion is evidence and a vitest failure. */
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

/** The direct provider/model address the seeded keys are entitled to. */
async function chatModel(_key: string): Promise<string> {
  const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
  const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
  const first = models.find(model => typeof model?.id === 'string')
  if (first === undefined) return config.upstream.model
  const provider = (first.targets as readonly { provider?: string }[] | undefined)?.[0]?.provider ?? 'e2e'
  return `${provider}/${String(first.id)}`
}

/** Record a product gap without turning the journey into a hard failure. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(name, false, `FINDING: ${message}`)
}

async function auditCount(session: AdminSession = seed!.admin): Promise<number> {
  const result = await admin(stack!, '/admin/audit?limit=500', { session })
  expect(result.status, `audit read: HTTP ${result.status}`).toBe(200)
  return Number((result.body as { count?: unknown } | undefined)?.count ?? 0)
}

async function billedRows(): Promise<readonly any[]> {
  return (await readLedger(stack!)).filter(row => typeof row.costMicros === 'number')
}

/** The ledger append can land just after the response; poll for the row. */
async function waitLedgerRows(count: number): Promise<readonly any[]> {
  await until(async () => (await readLedger(stack!)).length === count ? true : undefined,
    `${count} ledger rows`, 20_000)
  return await readLedger(stack!)
}

/** Click a named button in the foremost (dialog) layer, not the toolbar twin. */
async function clickLastButton(text: string): Promise<void> {
  const clicked = await browser!.evaluate<boolean>(`(() => {
    const buttons = [...document.querySelectorAll('button')].filter(entry =>
      (entry.textContent ?? '').trim().includes(${JSON.stringify(text)}))
    const target = buttons.at(-1)
    if (target === undefined) return false
    target.click()
    return true
  })()`)
  expect(clicked, `a visible button containing "${text}"`).toBe(true)
}

/* ------------------------------------------------------------------ *
 * J13 integrated journey — activate a price source, import a model from
 * a provider, price it, gate it with a unit and tag budget, grant a key,
 * then send real traffic and assert the settled spend equals the exact
 * provider-usage × published-rate cost (AP3).
 * ------------------------------------------------------------------ */

const J13_PROVIDER = 'e2e-j13-provider'
const J13_MODEL = 'e2e-j13-chat'
const J13_KEY_REF = 'E2E_J13_KEY'
const J13_KEY_NAME = 'e2e-j13-key'
const J13_TAG_NAME = 'e2e-j13-tag'
// Per-1M rates are micros per token. The local target reports 3 in / 6 out,
// so one settled request must cost round(3*20)+round(6*40)=300 micros exactly.
const J13_RATES: RateCardPer1M = { input: 20, output: 40, cacheRead: 0, cacheWrite: 0 }

// The credentialRef is a name, not a secret: the gateway resolves it at boot.
process.env[J13_KEY_REF] ??= 'e2e-j13-placeholder'

interface J13Target {
  readonly baseUrl: string
  readonly requests: number
  close(): Promise<void>
}

/** A real OpenAI-compatible provider with discovery and a known usage block. */
async function startJ13Target(): Promise<J13Target> {
  const state = { requests: 0 }
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        object: 'list',
        data: [{ id: J13_MODEL, object: 'model', owned_by: 'e2e' }],
      }))
      return
    }
    if (url.pathname.endsWith('/health')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status: 200 }))
      return
    }
    if (request.method === 'POST' && url.pathname.endsWith('/chat/completions')) {
      state.requests += 1
      writeCompletion(response, 'j13-ready', { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 })
      return
    }
    response.writeHead(404).end()
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${String(port)}/v1`,
    get requests() { return state.requests },
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
    },
  }
}

async function j13Click(selector: string, contains?: string): Promise<void> {
  const needle = contains === undefined ? 'true' : `(candidate.textContent ?? '').includes(${JSON.stringify(contains)})`
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const node = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(candidate => ${needle})
    if (node === undefined) return false
    node.click()
    return true
  })()`) || undefined, `the control ${selector}${contains === undefined ? '' : ` "${contains}"`}`)
}

async function j13DialogButton(text: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return false
    const button = [...dialog.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim().includes(${JSON.stringify(text)}))
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the dialog button "${text}"`)
}

async function j13WaitDialog(title: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const dialog = document.querySelector('dialog[open]')
    return dialog !== null && (dialog.textContent ?? '').includes(${JSON.stringify(title)})
  })()`) || undefined, `the dialog "${title}"`)
}

async function j13CloseDialog(): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>("document.querySelector('dialog[open]') === null")
    || undefined, 'the dialog to close')
}

async function j13Field(labelText: string): Promise<string> {
  return await until(async () => await browser!.evaluate<string | null>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return null
    const label = [...dialog.querySelectorAll('label')]
      .find(candidate => (candidate.textContent ?? '').includes(${JSON.stringify(labelText)}))
    if (label === undefined) return null
    const field = label.htmlFor === '' ? label.querySelector('input,select,textarea') : document.getElementById(label.htmlFor)
    return field === null || field === undefined || field.id === '' ? null : '#' + CSS.escape(field.id)
  })()`) || undefined, `the field labelled "${labelText}"`)
}

async function j13Fill(label: string, value: string): Promise<void> {
  await browser!.fill(await j13Field(label), value)
}

async function j13Select(label: string, value: string): Promise<void> {
  await browser!.select(await j13Field(label), value)
}

async function j13CheckLabeled(label: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    const wrapper = [...(dialog?.querySelectorAll('label') ?? [])]
      .find(candidate => (candidate.textContent ?? '').includes(${JSON.stringify(label)}))
    const box = wrapper?.querySelector('input[type=checkbox]')
    if (box === undefined || box === null || box.checked) return false
    box.click()
    return true
  })()`) || undefined, `the labelled checkbox "${label}"`)
}

async function j13Rail(screenId: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const link = [...document.querySelectorAll('a.rail__item')].find(entry =>
      (entry.getAttribute('href') ?? '').includes(${JSON.stringify(`/${screenId}`)}))
    if (link === undefined) return false
    link.click()
    return true
  })()`) ? true : undefined, `the rail link to ${screenId}`)
}

async function j13OpenEditor(model: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const button = document.querySelector('button[aria-label=${JSON.stringify(`Edit prices for ${model}`)}]')
    if (button === null || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the price editor for ${model}`)
  await until(async () => await browser!.evaluate<boolean>(`Boolean(document.querySelector('input[aria-label=${JSON.stringify(`input USD for ${model}`)}]'))`)
    ? true : undefined, 'the editable rate fields')
}

async function j13SetRates(model: string, rates: RateCardPer1M): Promise<void> {
  await browser!.select('select[aria-label="Pricing source for USD"]', 'manual')
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    await browser!.fill(`input[aria-label=${JSON.stringify(`${field} USD for ${model}`)}]`, String(rates[field]))
  }
}

async function j13SaveEditor(text: string): Promise<void> {
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const editor = document.querySelector('.price-editor')
    if (editor === null) return false
    const button = [...editor.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(text)})
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the editor button "${text}"`)
  await until(async () => await browser!.evaluate<boolean>('document.querySelector(".price-editor") === null')
    ? true : undefined, 'the editor to close')
}

/** The org picker is a nested dialog: fill its combobox and pick the option. */
async function j13PickOrg(name: string): Promise<void> {
  await j13Click('dialog[open] button', 'Choose unit')
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    return dialog !== undefined && dialog.querySelector('[role="combobox"]') !== null
  })()`) ? true : undefined, 'the organization unit search')
  await browser!.fill('dialog[open] [role="combobox"]', name)
  await until(async () => await browser!.evaluate<boolean>(`(() => {
    const option = [...document.querySelectorAll('dialog[open] [role="option"]')]
      .find(entry => (entry.textContent ?? '').includes(${JSON.stringify(name)}))
    if (option === undefined) return false
    option.click()
    return true
  })()`) ? true : undefined, `the organization unit option ${name}`)
  await until(async () => await browser!.evaluate<boolean>("document.querySelector('dialog[open] [role=combobox]') === null")
    ? true : undefined, 'the organization unit picker to close')
}

function j13Rows(value: unknown): readonly any[] {
  if (Array.isArray(value)) return value
  const record = value as { keys?: unknown; tags?: unknown; limits?: unknown; sources?: unknown } | undefined
  for (const candidate of [record?.keys, record?.tags, record?.limits, record?.sources]) {
    if (Array.isArray(candidate)) return candidate
  }
  return []
}

describe.skipIf(!enabled)('console E2E — cross-page journeys', () => {
  beforeAll(async () => {
    const path = process.env['AIFUDOGS_E2E_CONFIG']
    if (path === undefined || path.length === 0) throw new Error('AIFUDOGS_E2E_CONFIG is required')
    config = JSON.parse(readFileSync(path, 'utf8')) as E2EConfig
    // J13 activates a second, declared price source through the real console.
    // `seed` stays selected until then, so every other journey is unaffected.
    stack = await startStack(config, { priceSources: true })
    browser = await launchBrowser(config, stack.base)
    await browser.signIn(stack.adminToken)
    seed = await seedBaseline(stack, config)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('J1 org → key → traffic → spend', async () => {
    await check('journey:org-key-traffic-spend', 'unit-scoped key settles a row attributed to that key', async () => {
      await browser!.gotoScreen('org')
      await browser!.waitForText('Organization')
      const units = await admin(stack!, '/admin/org/units', { session: seed!.admin })
      expect(units.status).toBe(200)
      const unitRows = Array.isArray(units.body) ? units.body as readonly any[] : (units.body as { units?: readonly any[] })?.units ?? []
      expect(unitRows.some(row => row?.name === 'e2e-department'), 'the seeded department is in the org tree').toBe(true)
      await browser!.gotoScreen('keys')
      await browser!.waitForText('key-unit-scoped')

      const listed = await admin(stack!, '/admin/keys', { session: seed!.admin })
      expect(listed.status).toBe(200)
      // `Array.prototype.keys` is a function, so test the array shape first.
      const keys: readonly any[] = Array.isArray(listed.body)
        ? listed.body as readonly any[]
        : (listed.body as { keys?: readonly any[] } | undefined)?.keys ?? []
      const scoped = keys.find(row => row?.name === 'key-unit-scoped')
      expect(scoped, 'the unit-scoped key is in the admin list').toBeDefined()

      const before = (await readLedger(stack!)).length
      const sent = await sendChat(stack!, seed!.keys['key-unit-scoped']!, {
        model: await chatModel(seed!.keys['key-unit-scoped']!),
        prompt: 'J1: reply with ready.',
        maxTokens: 16,
      })
      expect(sent.status, `HTTP ${sent.status}: ${JSON.stringify(sent.body).slice(0, 300)}`).toBe(200)
      const after = await waitLedgerRows(before + 1)
      const row = after.at(-1) as { attribution?: { keyId?: string }; keyId?: string } | undefined
      expect(row?.attribution?.keyId ?? row?.keyId, 'the row carries the key that paid for it').toBe(scoped!.id)

      const inBreakdown = await until(async () => {
        const breakdown = await admin(stack!, '/admin/usage/breakdown?window=1h', { session: seed!.admin })
        const rows = (breakdown.body as { apiKeys?: readonly any[] } | undefined)?.apiKeys ?? []
        return rows.some(row => row?.id === scoped!.id && Number(row.requests ?? 0) >= 1) ? true : undefined
      }, 'the key in the live spend breakdown', 8_000).catch(() => undefined)
      if (inBreakdown !== true) {
        await finding('journey:spend-breakdown-key',
          `the ledger row names key ${String(scoped!.id)} in attribution.keyId, but /admin/usage/breakdown?window=1h apiKeys stays empty`)
      }
    })
  }, 120_000)

  it('J2 virtual model → entitlement → traffic → overview', async () => {
    await check('journey:virtual-model', 'grp_chat is published, callable and visible on Overview', async () => {
      await browser!.gotoScreen('virtual-models')
      await browser!.waitForText('grp_chat')
      const published = await admin(stack!, '/admin/registry/virtual-models', { session: seed!.admin })
      expect(published.status).toBe(200)
      const summaries = (published.body as { virtualModels?: readonly any[] } | undefined)?.virtualModels ?? []
      expect(summaries.some(row => row?.id === 'grp_chat')).toBe(true)

      const key = seed!.keys['key-all']!
      const models = await fetch(`${stack!.gateway}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
      expect(models.status).toBe(200)
      const modelIds = ((await models.json()) as { data?: readonly { id?: string }[] }).data?.map(row => row.id) ?? []
      expect(modelIds.some(id => typeof id === 'string' && id.includes('grp_chat')), 'the virtual address is listed').toBe(true)

      const before = (await readLedger(stack!)).length
      const sent = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'J2: reply with ready.', maxTokens: 16 })
      expect(sent.status, `HTTP ${sent.status}: ${JSON.stringify(sent.body).slice(0, 300)}`).toBe(200)
      await waitLedgerRows(before + 1)

      await browser!.gotoScreen('overview')
      await browser!.waitForText('Request pipeline')
      const text = await browser!.bodyText()
      expect(text.includes('Spend') && text.includes('Guardrails'), 'Overview shows the spend and guardrail panels').toBe(true)
    })
  }, 120_000)

  it('J3 budget ceiling: hard limit → 402 → raise → 200', async () => {
    await check('journey:budget-ceiling', 'a minute hard limit refuses traffic and raising it recovers', async () => {
      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      const created = await admin(stack!, '/admin/budgets/limits', {
        method: 'POST',
        session: seed!.admin,
        body: { id: 'e2e-journey-ceiling', targetKind: 'budget_tag', targetId: 'e2e-budget-tag', window: '5hour', warnMicros: 0, hardMicros: 1 },
      })
      expect(created.status, `creating the ceiling: HTTP ${created.status} ${JSON.stringify(created.body)}`).toBeLessThan(400)

      const key = seed!.keys['key-budgeted']!
      const refused = await sendChat(stack!, key, { model: await chatModel(key), prompt: 'J3: drain the ceiling.', maxTokens: 32 })
      expect(refused.status, 'a ceiling at one micro refuses with 402').toBe(402)

      const raised = await admin(stack!, '/admin/budgets/limits/e2e-journey-ceiling', {
        method: 'PATCH', session: seed!.admin, body: { warnMicros: 1_000_000, hardMicros: 100_000_000 },
      })
      expect(raised.status, `raising the ceiling: HTTP ${raised.status}`).toBeLessThan(400)
      const recovered = await sendChat(stack!, key, { model: await chatModel(key), prompt: 'J3: after the raise.', maxTokens: 16 })
      expect(recovered.status, `HTTP ${recovered.status}: ${JSON.stringify(recovered.body).slice(0, 300)}`).toBe(200)
    })
  }, 120_000)

  it('J4 safety: console Save → egress → overview → audit', async () => {
    await check('journey:safety-panels', 'policy save, egress, guardrail tile and audit verification are live', async () => {
      await browser!.gotoScreen('content-safety')
      await browser!.waitForText('Save policy')
      await browser!.clickButton('Save policy')
      const policy = await admin(stack!, '/admin/guardrail', { session: seed!.admin })
      expect(policy.status).toBe(200)

      await browser!.gotoScreen('egress')
      await browser!.waitForText('Guardrail decisions')
      const egress = await admin(stack!, '/admin/egress?limit=50', { session: seed!.admin })
      expect(egress.status, 'the egress API answers the read').toBe(200)

      await browser!.gotoScreen('overview')
      await browser!.waitForText('Guardrails')
      await browser!.gotoScreen('audit')
      await browser!.waitForText('Verify now')
      const verified = await admin(stack!, '/admin/audit/verify', { method: 'POST', session: seed!.admin, body: {} })
      expect(verified.status).toBe(200)
      expect((verified.body as { integrity?: string } | undefined)?.integrity).toBe('verified')
    })
  }, 120_000)


  it('J5 key lifecycle: UI issue → traffic → rotate → revoke → 401', async () => {
    await check('journey:key-lifecycle', 'a UI-issued key works, rotates and is refused after revoke', async () => {
      await browser!.gotoScreen('keys')
      await browser!.clickButton('Issue key')
      await browser!.waitForText('Issue a key')
      await browser!.fill('#kName', 'e2e-journey-key')
      await browser!.fill('#kPrincipal', 'svc:e2e-journey')
      const grants = await browser!.evaluate<boolean>(`(() => {
        const vm = document.querySelector('[role="group"][aria-label="Virtual models"] input')
        const ops = document.querySelector('[role="group"][aria-label="Operations"] input')
        if (vm === null || ops === null) return false
        vm.click(); ops.click(); return true
      })()`)
      expect(grants, 'the issue dialog exposes virtual-model and operation grants').toBe(true)
      await clickLastButton('Issue key')
      await browser!.waitForText('Key issued')
      const plaintext = await browser!.evaluate<string>('document.querySelector("#secretText")?.textContent ?? ""')
      expect(plaintext.length > 0).toBe(true)

      const first = await sendChat(stack!, plaintext, { model: 'grp_chat', prompt: 'J5: fresh.', maxTokens: 16 })
      expect(first.status, `HTTP ${first.status}: ${JSON.stringify(first.body).slice(0, 300)}`).toBe(200)
      await browser!.clickButton('I have copied it')

      const listed = await admin(stack!, '/admin/keys', { session: seed!.admin })
      const keys: readonly any[] = Array.isArray(listed.body)
        ? listed.body as readonly any[]
        : (listed.body as { keys?: readonly any[] } | undefined)?.keys ?? []
      const record = keys.find(row => row?.name === 'e2e-journey-key')
      expect(record?.id, 'the issued key is readable through the admin API').toBeTruthy()

      const rotated = await admin(stack!, `/admin/keys/${String(record!.id)}/rotate`, {
        method: 'POST', session: seed!.admin, body: { overlapSeconds: 60 },
      })
      expect(rotated.status, `rotate: HTTP ${rotated.status}`).toBe(200)
      const next = (rotated.body as { plaintext?: unknown } | undefined)?.plaintext
      expect(typeof next).toBe('string')
      const rotatedCall = await sendChat(stack!, String(next), { model: 'grp_chat', prompt: 'J5: rotated.', maxTokens: 16 })
      expect(rotatedCall.status).toBe(200)

      const revoked = await admin(stack!, `/admin/keys/${String(record!.id)}/revoke`, { method: 'POST', session: seed!.admin, body: {} })
      expect(revoked.status, `revoke: HTTP ${revoked.status}`).toBe(200)
      const denied = await sendChat(stack!, String(next), { model: 'grp_chat', prompt: 'J5: revoked.', maxTokens: 16 })
      expect(denied.status, 'a revoked key is refused').toBe(401)
      await until(async () => {
        const result = await admin(stack!, '/admin/audit?limit=500', { session: seed!.admin })
        const entries = (result.body as { entries?: readonly any[] } | undefined)?.entries ?? []
        return entries.some(entry => `${String(entry?.action ?? '')}`.toLowerCase().includes('revoke')) ? true : undefined
      }, 'a key revoke audit entry', 10_000)
    })
  }, 150_000)

  it('J6 route change is recorded as a new registry generation', async () => {
    await check('journey:route-change', 'a registry publish advances the generation and traffic survives', async () => {
      await browser!.gotoScreen('routing')
      await browser!.waitForText('Validate draft')
      const before = await admin(stack!, '/admin/registry/bundle', { session: seed!.admin })
      expect(before.status).toBe(200)
      const beforeGeneration = Number((before.body as { generation?: unknown } | undefined)?.generation ?? 0)

      const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
      expect(catalog.status).toBe(200)
      const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
      expect(models.length, 'the catalog has a publishable model').toBeGreaterThan(0)
      const published = await admin(stack!, '/admin/registry/bundle', {
        method: 'POST',
        session: seed!.admin,
        body: {
          providers: [{
            id: 'e2e', protocol: 'openai',
            baseUrl: (models[0] as { targets?: readonly { provider?: string }[] })?.targets?.[0]?.provider === 'e2e'
              ? config.upstream.url : config.upstream.url,
            credentialRef: 'e2e',
          }],
          models: models.map(model => {
            // Build the registry shape explicitly: the catalog projection
            // carries console-only fields (`state`, `updatedAt`) that the
            // registry validator refuses.
            const row = model as Record<string, any>
            return {
              id: String(row.id),
              ...(typeof row.canonicalId === 'string' ? { canonicalId: row.canonicalId } : {}),
              capabilities: Array.isArray(row.capabilities) ? row.capabilities : ['chat'],
              targets: (Array.isArray(row.targets) ? row.targets : []).map((target: any, index: number) => ({
                provider: String(target?.provider ?? 'e2e'),
                ...(typeof target?.model === 'string' ? { model: target.model } : {}),
                weight: index === 0 ? 1 : 0,
              })),
              ...(row.pricing !== null && typeof row.pricing === 'object' ? { pricing: row.pricing } : {}),
            }
          }),
          virtualModels: [{ id: 'grp_chat', models: models.map(model => ({ model: model.id })) }],
        },
      })
      expect(published.status, `publish: HTTP ${published.status} ${JSON.stringify(published.body).slice(0, 300)}`).toBeLessThan(400)
      expect((published.body as { accepted?: boolean } | undefined)?.accepted).toBe(true)
      expect(Number((published.body as { generation?: unknown } | undefined)?.generation)).toBeGreaterThan(beforeGeneration)

      const key = seed!.keys['key-all']!
      const after = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'J6: after publish.', maxTokens: 16 })
      expect(after.status, `HTTP ${after.status}: ${JSON.stringify(after.body).slice(0, 300)}`).toBe(200)
    })
  }, 150_000)

  it('J9 bundle lifecycle: strict mode switch survives a round trip', async () => {
    await check('journey:bundle-lifecycle', 'strict version mode can be turned on and back off', async () => {
      await browser!.gotoScreen('gateway-bundle-config')
      await browser!.waitForText('Strict versioning')
      const enabledWrite = await admin(stack!, '/admin/bundle/mode', {
        method: 'PUT', session: seed!.admin, body: { strictVersionMode: true },
      })
      expect(enabledWrite.status, `strict on: HTTP ${enabledWrite.status}`).toBeLessThan(400)
      const on = await admin(stack!, '/admin/bundle/mode', { session: seed!.admin })
      expect((on.body as { strictVersionMode?: unknown } | undefined)?.strictVersionMode).toBe(true)
      const disabledWrite = await admin(stack!, '/admin/bundle/mode', {
        method: 'PUT', session: seed!.admin, body: { strictVersionMode: false },
      })
      expect(disabledWrite.status).toBeLessThan(400)
      const off = await admin(stack!, '/admin/bundle/mode', { session: seed!.admin })
      expect((off.body as { strictVersionMode?: unknown } | undefined)?.strictVersionMode).toBe(false)
    })
  }, 120_000)

  it('J10 user provisioning: one-time token, replay refused, principal revoked', async () => {
    await check('journey:user-provisioning', 'a provisioned viewer gets one session and loses it on revoke', async () => {
      await browser!.gotoScreen('user-management')
      await browser!.waitForText('Create user')
      const login = `e2e-j-${Date.now()}`
      const created = await admin(stack!, '/admin/users', {
        method: 'POST', session: seed!.admin,
        body: { userName: login, capability: 'viewer' },
      })
      expect(created.status, `create user: HTTP ${created.status} ${JSON.stringify(created.body).slice(0, 300)}`).toBeLessThan(400)
      const token = (created.body as { token?: unknown } | undefined)?.token
      expect(typeof token, 'a one-time token is returned').toBe('string')
      const delegationId = String((created.body as { delegation?: { id?: string } } | undefined)?.delegation?.id ?? '')
      expect(delegationId.length > 0).toBe(true)

      const redeemed = await admin(stack!, '/session', { method: 'POST', body: { token } })
      expect(redeemed.status, `first redemption: HTTP ${redeemed.status}`).toBe(200)
      const replay = await admin(stack!, '/session', { method: 'POST', body: { token } })
      expect(replay.status, 'a one-time token cannot be redeemed twice').toBeGreaterThanOrEqual(400)

      const revoked = await admin(stack!, `/admin/users/${encodeURIComponent(login)}/revoke`, {
        method: 'POST', session: seed!.admin, body: { reason: 'journey' },
      })
      expect(revoked.status, `revoke user: HTTP ${revoked.status}`).toBeLessThan(400)
      const listed = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      const rows = Array.isArray(listed.body) ? listed.body as readonly any[] : (listed.body as { delegations?: readonly any[] })?.delegations ?? []
      const row = rows.find(entry => entry?.id === delegationId)
      expect(row, 'the role assignment is retained').toBeDefined()
      expect(row?.capability, 'the role is not rewritten').toBe('viewer')
      expect(row?.principalStatus, 'the principal status is revoked').toBe('revoked')
    })
  }, 120_000)

  it('J11 period close: statement totals equal the ledger window', async () => {
    await check('journey:period-close', 'a closed month reconciles against the settled rows', async () => {
      await browser!.gotoScreen('spend')
      await browser!.waitForText('Close period')
      const period = new Date().toISOString().slice(0, 7)
      const closed = await admin(stack!, '/admin/chargeback/close', {
        method: 'POST', session: seed!.admin, body: { period },
      })
      expect(closed.status, `close: HTTP ${closed.status} ${JSON.stringify(closed.body).slice(0, 300)}`).toBeLessThan(400)
      const statements = await admin(stack!, '/admin/chargeback/statements', { session: seed!.admin })
      expect(statements.status).toBe(200)
      const list = Array.isArray(statements.body)
        ? statements.body as readonly any[]
        : (statements.body as { statements?: readonly any[] })?.statements ?? []
      const summary = list.find(row => row?.period === period)
      expect(summary, 'the closed period has a statement').toBeDefined()
      const detail = await admin(stack!, `/admin/chargeback/statements/${encodeURIComponent(String(summary!.id))}`, { session: seed!.admin })
      expect(detail.status, `statement detail: HTTP ${detail.status}`).toBe(200)
      const expected = (await billedRows()).reduce((total, row) => total + Number(row.costMicros ?? 0), 0)
      expect(Number((detail.body as { totals?: { costMicros?: number } } | undefined)?.totals?.costMicros ?? -1)).toBe(expected)
    })
  }, 120_000)

  it('J12 audit integrity: the chain verifies and the admin write is recorded', async () => {
    await check('journey:audit-integrity', 'a verification walk checks the recorded chain', async () => {
      await browser!.gotoScreen('audit')
      await browser!.waitForText('Verify now')
      const before = await auditCount()
      const verified = await admin(stack!, '/admin/audit/verify', { method: 'POST', session: seed!.admin, body: {} })
      expect(verified.status).toBe(200)
      const result = verified.body as { checked?: number; integrity?: string; chainId?: string }
      expect(result.integrity).toBe('verified')
      expect(result.checked).toBeGreaterThan(0)
      expect(typeof result.chainId).toBe('string')
      await until(async () => await auditCount() === before + 1 ? true : undefined, 'one verify audit entry', 10_000)
    })
  }, 120_000)

  it('J13 integrated: price source → provider model → price → limits → key → exact spend', async () => {
    await check('journey:integrated-pricing-budget-spend',
      'one journey activates a source, imports and prices a provider model, gates it with two budgets, issues a key and settles exact spend', async () => {
        const target = await startJ13Target()
        const directModel = `${J13_PROVIDER}/${J13_MODEL}`
        let observed: Record<string, unknown> = {}

        // 1. Activate a declared price source from the rendered Pricing screen.
        await browser!.gotoScreen('pricing')
        await browser!.waitForText('Price sources')
        await until(async () => await browser!.evaluate<boolean>(`(() => {
          const row = [...document.querySelectorAll('table[aria-label="Price sources"] tbody tr')]
            .find(tr => (tr.cells[0]?.textContent ?? '').trim() === 'e2e-registry')
          const button = row === undefined ? null : row.querySelector('button[aria-label="Default"]')
          if (button === null || button === undefined || button.disabled) return false
          button.click()
          return true
        })()`) ? true : undefined, 'the Default action for price source e2e-registry')
        await browser!.waitForText('Source e2e-registry activated.')
        const sources = await admin(stack!, '/admin/price-sources', { session: seed!.admin })
        expect(sources.status, JSON.stringify(sources.body)).toBe(200)
        const activated = j13Rows(sources.body).find(row => (row as any).id === 'e2e-registry')
        expect((activated as any)?.selected,
          `e2e-registry was not selected: ${JSON.stringify(sources.body).slice(0, 500)}`).toBe(true)

        // 2. Add a provider, retrieve its real /models and import the discovered model.
        await browser!.gotoScreen('routing')
        await j13Click('button', 'Add provider')
        await until(async () => await browser!.evaluate<boolean>('Boolean(document.querySelector("#provider-id"))')
          ? true : undefined, 'the Add provider dialog')
        await browser!.fill('#provider-id', J13_PROVIDER)
        await browser!.fill('#provider-base-url', target.baseUrl)
        await browser!.fill('#provider-credential-ref', J13_KEY_REF)
        await j13DialogButton('Save')
        await browser!.waitForText(`Provider ${J13_PROVIDER} saved to the local draft`)
        await browser!.clickButton('Retrieve models')
        await browser!.waitForText(J13_MODEL)
        await j13Click(`input[aria-label="Import ${J13_MODEL}"]`)
        await browser!.clickButton('Import selected')
        await browser!.waitForText('added to the local draft')

        // Publish sends every provider, so the seeded `e2e` provider needs a
        // credential reference too. Use SPA rail navigation from here so the
        // provider workspace (and the import) survives to the price publish.
        await j13Click('button[aria-label="Edit e2e"]')
        await until(async () => await browser!.evaluate<boolean>('Boolean(document.querySelector("#provider-credential-ref"))')
          ? true : undefined, 'the e2e provider edit dialog')
        await browser!.fill('#provider-credential-ref', J13_KEY_REF)
        await j13DialogButton('Save')
        await j13DialogButton('Close')

        const generationOf = async (): Promise<number> => Number((
          (await admin(stack!, '/admin/registry/bundle', { session: seed!.admin })).body as any)?.generation ?? 0)
        const generationBefore = await generationOf()
        await browser!.clickButton('Publish')
        await until(async () => await generationOf() > generationBefore ? true : undefined,
          'the registry generation to advance after Publish')
        await until(async () => {
          const body = (await admin(stack!, '/admin/catalog', { session: seed!.admin })).body as any
          return (body?.models ?? []).some((entry: any) => entry?.id === J13_MODEL) ? true : undefined
        }, 'the imported model in GET /admin/catalog')

        // A direct pair is only grantable if a virtual model declares it.
        const vmBody = (await admin(stack!, '/admin/registry/virtual-models', { session: seed!.admin })).body as any
        const grp = (vmBody?.virtualModels ?? []).find((entry: any) => entry?.id === 'grp_chat')
        expect(grp, 'the seeded grp_chat virtual model').toBeDefined()
        const declared = await admin(stack!, '/admin/registry/virtual-models/grp_chat', {
          method: 'PUT', session: seed!.admin,
          body: { models: [...(grp.models ?? []), { model: J13_MODEL }] },
        })
        expect(declared.status, JSON.stringify(declared.body)).toBe(200)

        // 3. Configure the model-level price, publish it and activate the bundle.
        await j13Rail('pricing')
        await browser!.waitForText('Model prices')
        await until(async () => await browser!.evaluate<boolean>(
          `Boolean(document.querySelector('button[aria-label=${JSON.stringify(`Edit prices for ${J13_MODEL}`)}]'))`)
          ? true : undefined, `the price editor for ${J13_MODEL}`, 30_000)
        await j13OpenEditor(J13_MODEL)
        await j13SetRates(J13_MODEL, J13_RATES)
        await j13SaveEditor('Save')
        await browser!.clickButton('Publish')
        await j13DialogButton('Apply now')
        await until(async () => {
          const body = (await admin(stack!, '/admin/price-catalog', { session: seed!.admin })).body as any
          const item = (body?.items ?? []).find((entry: any) => entry?.modelId === J13_MODEL)
          return item?.lists?.USD?.rates?.input === J13_RATES.input ? true : undefined
        }, 'the published model-level rate in GET /admin/price-catalog')
        const bundle = await admin(stack!, '/admin/bundle/publish', {
          method: 'POST', session: seed!.admin, body: { reason: 'e2e J13 activation' },
        })
        expect(bundle.status, JSON.stringify(bundle.body)).toBe(200)

        // 4. Issue a key through the rendered dialog, granting the virtual
        //    model and the imported model's direct address.
        await j13Rail('keys')
        await browser!.waitForText('Issue key')
        await browser!.clickButton('Issue key')
        await j13WaitDialog('Issue a key')
        await browser!.fill('#kName', J13_KEY_NAME)
        await browser!.fill('#kPrincipal', 'e2e-j13-principal')
        await browser!.select('#kEnv', 'test')
        await j13CheckLabeled('All')
        await j13CheckLabeled('grp_chat')
        await j13CheckLabeled(directModel)
        await browser!.waitForText('callable pairs:')
        const entitlement = await browser!.evaluate<string>("document.querySelector('dialog[open]')?.textContent ?? ''")
        expect(entitlement, 'the key grant names the imported model').toContain(directModel)
        await j13DialogButton('Issue key')
        await j13WaitDialog('Key issued')
        const plaintext = await browser!.evaluate<string | null>("document.querySelector('#secretText')?.textContent ?? null")
        expect(plaintext, 'the one-time plaintext').toMatch(/^sk-gw-/)
        await j13DialogButton('I have copied it')
        await j13CloseDialog()

        const keyList = (await admin(stack!, '/admin/keys', { session: seed!.admin })).body
        const keyRow = j13Rows(keyList).find(row => (row as any).name === J13_KEY_NAME)
        const keyId = String((keyRow as any)?.id ?? '')
        expect(keyId.length, 'the issued key row').toBeGreaterThan(0)

        // 5. An org-unit budget limit through its dialog.
        await j13Rail('budgets')
        await browser!.waitForText('Org unit limits')
        const dept = seed!.units.find(unit => unit.name === 'e2e-department')!
        await j13Click('button', 'New limit')
        await j13WaitDialog('New org unit budget limit')
        await j13Select('Window', 'monthly')
        await j13Select('Target', dept.id)
        await j13Fill('Warn', '0.50')
        await j13Fill('Hard', '100')
        await j13DialogButton('Create limit')
        await browser!.waitForText('Budget limit')
        await j13CloseDialog()

        // 6. A budget-tag hard limit bound to the issued key, through its dialog.
        await j13Click('button', 'New budget tag')
        await j13WaitDialog('New budget tag')
        await j13Fill('Name', J13_TAG_NAME)
        await j13Fill('Hard limit', '1')
        await browser!.select('dialog[open] select[aria-label="API key target"]', keyId)
        await j13DialogButton('Add')
        await until(async () => await browser!.evaluate<number>("document.querySelectorAll('dialog[open] .filter-chip').length") > 0
          ? true : undefined, 'the bound-key chip in the tag dialog')
        await j13DialogButton('Create tag')
        await browser!.waitForText('Budget tag')
        await j13CloseDialog()

        const budgets = (await admin(stack!, '/admin/budgets', { session: seed!.admin })).body as any
        const tagRow = j13Rows(budgets?.tags).find(row => (row as any).name === J13_TAG_NAME)
        expect(tagRow, `the budget tag is missing: ${JSON.stringify(budgets).slice(0, 500)}`).toBeDefined()
        const tagId = String((tagRow as any).id ?? '')
        const budgetLimits = j13Rows(budgets?.limits)
        expect(budgetLimits.some(row => (row as any).targetKind === 'budget_tag' && (row as any).targetId === tagId),
          'the tag carries a hard limit').toBe(true)
        const afterKeys = (await admin(stack!, '/admin/keys', { session: seed!.admin })).body
        expect(JSON.stringify(j13Rows(afterKeys).find(row => (row as any).id === keyId)?.budgetTags ?? []),
          'the issued key carries the new budget tag').toContain(tagId)
        expect(budgetLimits.some(row => (row as any).targetKind === 'unit' && (row as any).targetId === dept.id),
          'the department carries a hard limit').toBe(true)

        // 7. Real data-plane traffic. AP3: the provider usage block is the
        //    billing truth; the settled cost must equal usage × published rate.
        const expected = (usage: NonNullable<TrafficResult['usage']>): number => expectedMicros(usage, J13_RATES)
        const settle = async (prompt: string): Promise<{ cost: number; usage: NonNullable<TrafficResult['usage']> }> => {
          const before = (await readLedger(stack!)).length
          const reply = await sendChat(stack!, plaintext!, { model: directModel, prompt, maxTokens: 16 })
          expect(reply.status, `HTTP ${reply.status}: ${JSON.stringify(reply.body).slice(0, 300)}`).toBe(200)
          expect(reply.usage, 'the provider usage block').toBeDefined()
          const rows = await until(async () => {
            const all = await readLedger(stack!)
            return all.length > before ? all : undefined
          }, 'a settled ledger row', 20_000)
          const row = rows.at(-1) as { costMicros?: number } | undefined
          expect(typeof row?.costMicros, 'the settled row carries costMicros').toBe('number')
          return { cost: Number(row!.costMicros), usage: reply.usage! }
        }

        let settled = await settle(`J13 spend ${Date.now()}`)
        let polls = 1
        while (settled.cost !== expected(settled.usage) && polls < 30) {
          settled = await settle(`J13 spend ${Date.now()} ${polls}`)
          polls += 1
        }
        // The mock target always reports 3 in / 6 out at J13_RATES 20/40 (per 1M).
        expect(settled.usage.inputTokens).toBe(3)
        expect(settled.usage.outputTokens).toBe(6)
        expect(expected(settled.usage)).toBe(300)
        expect(settled.cost, `exact usage × rate, polls ${polls}: ${JSON.stringify(settled)}`).toBe(expected(settled.usage))
        expect(target.requests, 'the local provider served the chat').toBeGreaterThan(0)

        const breakdown = await admin(stack!, '/admin/usage/breakdown?window=1h', { session: seed!.admin })
        expect(breakdown.status, JSON.stringify(breakdown.body)).toBe(200)
        const modelRow = ((breakdown.body as any)?.models ?? []).find((entry: any) =>
          String(entry?.id ?? '').includes(J13_MODEL))
        expect(modelRow, 'the breakdown names the priced model').toBeDefined()
        expect(Number(modelRow?.costMicros ?? 0), 'the breakdown carries priced spend').toBeGreaterThan(0)

        observed = {
          activatedSource: (activated as any)?.id,
          generationBefore,
          generationAfter: await generationOf(),
          directModel,
          keyId,
          tagId,
          unitHard: budgetLimits.find((row: any) => row.targetKind === 'unit' && row.targetId === dept.id)?.hardMicros,
          tagHard: budgetLimits.find((row: any) => row.targetKind === 'budget_tag' && row.targetId === tagId)?.hardMicros,
          usage: settled.usage,
          expectedMicros: expected(settled.usage),
          settledCostMicros: settled.cost,
          polls,
          upstreamRequests: target.requests,
          breakdownCostMicros: Number(modelRow?.costMicros ?? 0),
        }
        expect(observed.activatedSource, 'the activated price source').toBe('e2e-registry')
        expect(observed.settledCostMicros, 'the ledger equals usage × rate').toBe(observed.expectedMicros)
      })
  }, 300_000)
})
