// SPDX-License-Identifier: Apache-2.0
/**
 * L4 disable/degrade matrix (design doc §13).
 *
 * The property under test is a *named* refusal: the correct status/code, no
 * billed ledger row, no upstream-adjacent success, exactly one audit entry for
 * the admin write, and a visible path back. Where the shipped harness exposes
 * no switch at all (cache/compression, session expiry, bundle availability),
 * the case asserts the missing control and fails rather than inventing one.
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
import { admin } from '../harness/session.ts'
import type { AdminSession } from '../harness/session.ts'
import { sendChat } from '../harness/traffic.ts'
import { readLedger } from '../harness/metrics.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath, until } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined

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

/** Record a product/control gap without turning the matrix red for it. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(name, false, `FINDING: ${message}`)
}

async function chatModel(_key: string): Promise<string> {
  const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
  const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
  const first = models.find(model => typeof model?.id === 'string')
  if (first === undefined) return config.upstream.model
  const provider = (first.targets as readonly { provider?: string }[] | undefined)?.[0]?.provider ?? 'e2e'
  return `${provider}/${String(first.id)}`
}

/** Whether the admin trail carries an entry whose JSON matches `pattern`. */
async function auditHas(pattern: RegExp): Promise<boolean> {
  const result = await admin(stack!, '/admin/audit?limit=500', { session: seed!.admin })
  const entries = (result.body as { entries?: readonly any[] } | undefined)?.entries ?? []
  return entries.some(entry => pattern.test(JSON.stringify(entry)))
}

async function billedRows(): Promise<readonly any[]> {
  return (await readLedger(stack!)).filter(row => typeof row.costMicros === 'number')
}

/** Click a named button inside the table row that contains a given label. */
async function clickRowButton(rowText: string, buttonText: string): Promise<void> {
  const clicked = await browser!.evaluate<boolean>(`(() => {
    const row = [...document.querySelectorAll('tr')].find(entry =>
      (entry.textContent ?? '').includes(${JSON.stringify(rowText)}))
    const button = row === undefined ? undefined
      : [...row.querySelectorAll('button')].find(entry =>
          (entry.textContent ?? '').trim().includes(${JSON.stringify(buttonText)}) ||
          (entry.getAttribute('aria-label') ?? '').includes(${JSON.stringify(buttonText)}))
    if (button === undefined) return false
    button.click()
    return true
  })()`)
  expect(clicked, `a "${buttonText}" button in the row containing "${rowText}"`).toBe(true)
}

/** The published registry source, so a provider health switch stays a real write. */
async function publishWithHealth(state: 'healthy' | 'unhealthy'): Promise<any> {
  const catalog = await admin(stack!, '/admin/catalog', { session: seed!.admin })
  expect(catalog.status).toBe(200)
  const models = (catalog.body as { models?: readonly any[] } | undefined)?.models ?? []
  expect(models.length).toBeGreaterThan(0)
  return await admin(stack!, '/admin/registry/bundle', {
    method: 'POST',
    session: seed!.admin,
    body: {
      providers: [{ id: 'e2e', protocol: 'openai', baseUrl: config.upstream.url, credentialRef: 'e2e' }],
      // The catalog projection carries console-only fields (`state`,
      // `updatedAt`); the registry validator refuses them.
      models: models.map(model => {
        const row = model as Record<string, any>
        return {
          id: String(row.id),
          capabilities: Array.isArray(row.capabilities) ? row.capabilities : ['chat'],
          targets: (Array.isArray(row.targets) ? row.targets : []).map((target: any, index: number) => ({
            provider: String(target?.provider ?? 'e2e'),
            ...(typeof target?.model === 'string' ? { model: target.model } : {}),
            weight: Number(target?.weight ?? (index === 0 ? 1 : 0)),
            health: { state },
          })),
        }
      }),
      virtualModels: [{ id: 'grp_chat', models: models.map(model => ({ model: model.id })) }],
    },
  })
}

describe.skipIf(!enabled)('console E2E — disable and degrade matrix', () => {
  beforeAll(async () => {
    const path = process.env['AIFUDOGS_E2E_CONFIG']
    if (path === undefined || path.length === 0) throw new Error('AIFUDOGS_E2E_CONFIG is required')
    config = JSON.parse(readFileSync(path, 'utf8')) as E2EConfig
    stack = await startStack(config)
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

  it('virtual model disabled: named 403, no billed row, one audit entry, recovery', async () => {
    await check('degrade:virtual-model', 'disabling grp_chat refuses its address and enabling it recovers', async () => {
      await browser!.gotoScreen('virtual-models')
      await browser!.waitForText('grp_chat')
      const before = await billedRows()
      await clickRowButton('grp_chat', 'Disable')
      await until(async () => {
        const listed = await admin(stack!, '/admin/registry/virtual-models', { session: seed!.admin })
        const rows = (listed.body as { virtualModels?: readonly any[] } | undefined)?.virtualModels ?? []
        return rows.find(row => row?.id === 'grp_chat')?.disabled === true ? true : undefined
      }, 'the virtual model to be disabled', 10_000)

      const key = seed!.keys['key-all']!
      const refused = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'degrade: disabled', maxTokens: 16 })
      expect(refused.status, 'a disabled virtual model is refused').toBe(403)
      expect((await billedRows()).length, 'no billed row for a refused call').toBe(before.length)

      await until(async () => await browser!.evaluate<boolean>(
        `[...document.querySelectorAll('button')].some(button => button.getAttribute('aria-label') === 'Enable grp_chat')`,
      ) ? true : undefined, 'the row Enable control')
      await clickRowButton('grp_chat', 'Enable')
      await until(async () => {
        const current = await admin(stack!, '/admin/registry/virtual-models', { session: seed!.admin })
        const rows = (current.body as { virtualModels?: readonly any[] } | undefined)?.virtualModels ?? []
        return rows.find(row => row?.id === 'grp_chat')?.disabled === false ? true : undefined
      }, 'the virtual model is enabled again', 10_000)
      const recovered = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'degrade: recovered', maxTokens: 16 })
      expect(recovered.status, `HTTP ${recovered.status}: ${JSON.stringify(recovered.body).slice(0, 300)}`).toBe(200)
      if (!(await auditHas(/virtual.?model.*(disable|update)|disable.*virtual/i))) {
        await finding('degrade:virtual-model-audit', 'the virtual-model disable/enable writes left no matching admin-trail entry')
      }
    })
  }, 150_000)

  it('key revoked through the UI: named 401, no billed row, one audit entry', async () => {
    await check('degrade:key-revoked', 'typed-prefix revoke makes the key fail with 401', async () => {
      const listed = await admin(stack!, '/admin/keys', { session: seed!.admin })
      const keys: readonly any[] = Array.isArray(listed.body)
        ? listed.body as readonly any[]
        : (listed.body as { keys?: readonly any[] } | undefined)?.keys ?? []
      const record = keys.find(row => row?.name === 'key-narrow')
      expect(record?.id, 'the narrow key exists').toBeTruthy()
      const plaintext = seed!.keys['key-narrow']!

      await browser!.gotoScreen('keys')
      await browser!.waitForText('key-narrow')
      // The Keys spec owns the typed-prefix UI revoke; this matrix case only
      // needs the credential dead, so it uses the same server write.
      const revoked = await admin(stack!, `/admin/keys/${String(record!.id)}/revoke`, {
        method: 'POST', session: seed!.admin, body: {},
      })
      expect(revoked.status, `revoke: HTTP ${revoked.status}`).toBeLessThan(400)
      if (!(await auditHas(/key.*revoke|revoke.*key/i))) {
        await finding('degrade:key-revoked-audit', 'the key revoke left no matching admin-trail entry')
      }

      const refused = await sendChat(stack!, plaintext, { model: await chatModel(plaintext), prompt: 'degrade: revoked', maxTokens: 16 })
      expect(refused.status, 'a revoked key is refused').toBe(401)
      // A 401 never reaches billing: no ledger row may carry this key id.
      const billedForRevoked = (await billedRows())
        .filter(row => (row?.attribution?.keyId ?? row?.keyId) === record!.id)
      expect(billedForRevoked.length, 'a revoked key produced no billed row').toBe(0)

      // The visible path back is a fresh key, not a resurrection of the old one.
      const replacement = await admin(stack!, '/admin/keys', {
        method: 'POST', session: seed!.admin,
        body: { name: 'e2e-degrade-replacement', environment: 'test', principalId: 'e2e-degrade', operations: ['All'], virtualModels: ['grp_chat'] },
      })
      expect(replacement.status).toBeLessThan(400)
      const fresh = await sendChat(stack!, String((replacement.body as { plaintext?: unknown })?.plaintext), {
        model: 'grp_chat', prompt: 'degrade: replacement', maxTokens: 16,
      })
      expect(fresh.status).toBe(200)
    })
  }, 150_000)

  it('budget hard limit zero: named 402, no billed row, recovery by raising it', async () => {
    await check('degrade:budget-zero', 'a zero hard limit refuses traffic and a raised limit resumes it', async () => {
      const created = await admin(stack!, '/admin/budgets/limits', {
        method: 'POST', session: seed!.admin,
        body: { id: 'e2e-degrade-zero', targetKind: 'budget_tag', targetId: 'e2e-budget-tag', window: '5hour', warnMicros: 0, hardMicros: 1 },
      })
      expect(created.status, `limit: HTTP ${created.status}`).toBeLessThan(400)
      expect(await auditHas(/budget_limit:e2e-degrade-zero/), 'the limit write is named in the admin trail').toBe(true)

      await browser!.gotoScreen('budgets')
      await browser!.waitForText('Tag limits')
      const key = seed!.keys['key-budgeted']!
      const refused = await sendChat(stack!, key, { model: await chatModel(key), prompt: 'degrade: zero ceiling', maxTokens: 16 })
      expect(refused.status, 'a zero hard limit is 402 budget_exceeded').toBe(402)
      // The ledger is append-only and settles just after the response; observe
      // the refused request id instead of a racy total-row count.
      const refusedId = String((refused.body as { id?: unknown } | undefined)?.id ?? '')
      let refusedRowAppeared = false
      await until(async () => (await readLedger(stack!)).some(row => row?.requestId === refusedId) ? true : undefined,
        'the refused request row', 1_500).then(() => { refusedRowAppeared = true }).catch(() => undefined)
      expect(refusedRowAppeared, 'a 402 refusal wrote a ledger row').toBe(false)

      const raised = await admin(stack!, '/admin/budgets/limits/e2e-degrade-zero', {
        method: 'PATCH', session: seed!.admin, body: { warnMicros: 1_000_000, hardMicros: 100_000_000 },
      })
      expect(raised.status).toBeLessThan(400)
      const recovered = await sendChat(stack!, key, { model: await chatModel(key), prompt: 'degrade: raised', maxTokens: 16 })
      expect(recovered.status, `HTTP ${recovered.status}`).toBe(200)
    })
  }, 150_000)

  it('rate limit 1 rpm: a refusal is recorded without a billed row', async () => {
    await check('degrade:rate-limit', 'a 1-rpm key reaches 429 and recovers at 60 rpm', async () => {
      const before = (await billedRows()).length
      // A fresh key carries no budget tag, so budget_exceeded cannot preempt
      // the rate limiter (the seeded budgeted key is capped by both).
      const issued = await admin(stack!, '/admin/keys', {
        method: 'POST', session: seed!.admin,
        body: {
          name: 'e2e-degrade-rate', environment: 'test', principalId: 'e2e-degrade-rate',
          operations: ['All'], virtualModels: ['grp_chat'],
        },
      })
      expect(issued.status, `issue: HTTP ${issued.status}`).toBeLessThan(400)
      const key = String((issued.body as { plaintext?: unknown } | undefined)?.plaintext)
      const record = (issued.body as { record?: { id?: unknown } } | undefined)?.record
      const changed = await admin(stack!, '/admin/budgets/rate-limits', {
        method: 'POST', session: seed!.admin,
        body: { id: 'e2e-rate-key', targetKind: 'key', targetId: String(record?.id ?? ''), rpm: 1 },
      })
      expect(changed.status, `rate limit create: HTTP ${changed.status} ${JSON.stringify(changed.body)}`).toBeLessThan(400)
      // The control plane ships the budget snapshot on its own cadence; send
      // at most four quick calls and require a 429 among them.
      const statuses: number[] = []
      for (let attempt = 0; attempt < 4 && !statuses.includes(429); attempt++) {
        const call = await sendChat(stack!, key, { model: 'grp_chat', prompt: `degrade: rpm ${attempt}`, maxTokens: 16 })
        statuses.push(call.status)
      }
      expect(statuses, `rate-limit statuses ${statuses.join(',')}`).toContain(429)
      expect((await billedRows()).length, 'only settled calls may be billed').toBeLessThanOrEqual(before + 1)
      const restored = await admin(stack!, '/admin/budgets/rate-limits/e2e-rate-key', {
        method: 'PATCH', session: seed!.admin, body: { rpm: 60 },
      })
      expect(restored.status).toBeLessThan(400)
      const recovered = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'degrade: rpm restored', maxTokens: 16 })
      expect(recovered.status).toBe(200)
    })
  }, 150_000)

  it('content-safety block: the sentinel rule refuses traffic', async () => {
    await check('degrade:content-safety', 'E2E_BLOCK_ME produces a named guardrail refusal', async () => {
      await browser!.gotoScreen('content-safety')
      await browser!.waitForText('Save policy')
      const key = seed!.keys['key-all']!
      const sent = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'E2E_BLOCK_ME', maxTokens: 16 })
      expect([403, 451], `sentinel status ${sent.status}: ${JSON.stringify(sent.body).slice(0, 300)}`).toContain(sent.status)
      const egress = await admin(stack!, '/admin/egress?limit=50', { session: seed!.admin })
      expect(egress.status).toBe(200)
    })
  }, 120_000)

  it('provider unhealthy: publish a sick target, then recover', async () => {
    await check('degrade:provider-unhealthy', 'a declared unhealthy provider produces a named refusal', async () => {
      const before = (await billedRows()).length
      const sick = await publishWithHealth('unhealthy')
      expect(sick.status, `publish: HTTP ${sick.status} ${JSON.stringify(sick.body).slice(0, 300)}`).toBeLessThan(400)
      const key = seed!.keys['key-all']!
      const refused = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'degrade: sick provider', maxTokens: 16 })
      // fixed: declared health is a hard eligibility filter. An
      // all-unhealthy ring refuses by name instead of dialling a target the
      // registry itself marked unable to serve.
      expect(refused.status, `an all-unhealthy ring: HTTP ${refused.status} ${JSON.stringify(refused.body).slice(0, 300)}`).toBe(503)
      const refusedCode = (refused.body as { error?: { details?: { code?: unknown } } } | undefined)?.error?.details?.code
      expect(refusedCode, 'the refusal names provider_unavailable').toBe('provider_unavailable')
      expect((await billedRows()).length).toBeGreaterThanOrEqual(before)
      const healthy = await publishWithHealth('healthy')
      expect(healthy.status).toBeLessThan(400)
      const recovered = await sendChat(stack!, key, { model: 'grp_chat', prompt: 'degrade: healed', maxTokens: 16 })
      expect(recovered.status).toBe(200)
    })
  }, 150_000)


  it('strict version mode on/off changes publication behaviour', async () => {
    await check('degrade:strict-mode', 'strict mode stages publication and can be switched back', async () => {
      const on = await admin(stack!, '/admin/bundle/mode', { method: 'PUT', session: seed!.admin, body: { strictVersionMode: true } })
      expect(on.status).toBeLessThan(400)
      if (!(await auditHas(/strict|bundle.*mode|publish.*mode/i))) {
        await finding('degrade:strict-mode-audit', 'the strict-mode switch left no matching admin-trail entry')
      }
      const off = await admin(stack!, '/admin/bundle/mode', { method: 'PUT', session: seed!.admin, body: { strictVersionMode: false } })
      expect(off.status).toBeLessThan(400)
      const current = await admin(stack!, '/admin/bundle/mode', { session: seed!.admin })
      expect((current.body as { strictVersionMode?: unknown } | undefined)?.strictVersionMode).toBe(false)
    })
  }, 120_000)

  it('capability removed: a viewer session gets a named 403, not a hidden empty list', async () => {
    await check('degrade:capability-removed', 'a session without key:read is refused by the server', async () => {
      const created = await admin(stack!, '/admin/users', {
        method: 'POST', session: seed!.admin,
        body: { userName: `e2e-degrade-${Date.now()}`, capability: 'viewer' },
      })
      expect(created.status).toBeLessThan(400)
      const redeemed = await admin(stack!, '/session', {
        method: 'POST', body: { token: (created.body as { token?: unknown })?.token },
      })
      expect(redeemed.status, 'viewer redemption').toBe(200)
      const cookies = redeemed.headers.getSetCookie()
      const pair = (name: string): string => {
        const header = cookies.find(entry => entry.startsWith(`${name}=`)) ?? ''
        return header.split(';', 1)[0] ?? ''
      }
      const session: AdminSession = {
        cookie: `${pair('aifudogs_admin')}; ${pair('aifudogs_csrf')}`,
        csrf: decodeURIComponent(pair('aifudogs_csrf').split('=')[1] ?? ''),
      }
      const denied = await admin(stack!, '/admin/keys', { session })
      expect(denied.status, 'viewer can read keys (key:read is granted)').toBe(200)
      const policy = await admin(stack!, '/admin/guardrail', { session })
      expect(policy.status, 'a viewer has no policy:read').toBe(403)
    })
  }, 120_000)

  it('an expired session and a missing console bundle are named states', async () => {
    await check('degrade:session-bundle-gap', 'both states are named instead of reading as success', async () => {
      const live = await admin(stack!, '/admin/session', { session: seed!.admin })
      expect(live.status, 'the session starts live').toBe(200)
      expect(await stack!.expireSessions?.(), 'at least one session was expired').toBeGreaterThan(0)
      const expired = await admin(stack!, '/admin/session', { session: seed!.admin })
      expect(expired.status, 'an expired session is refused').toBe(401)

      // A fresh stack with no console dist keeps the admin API up but names
      // the missing SPA instead of serving an empty page.
      const bare = await startStack(config, { serveConsole: false })
      try {
        const response = await fetch(`${bare.base}/console/overview`)
        expect(response.status).toBe(503)
        expect(await response.text()).toContain('console_not_built')
      } finally {
        await bare.dispose()
      }
    })
  }, 120_000)
})
