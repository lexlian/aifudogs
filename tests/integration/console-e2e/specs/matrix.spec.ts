// SPDX-License-Identifier: Apache-2.0
/**
 * L4 "matrix" batch (design doc §15): capability matrix, error injection, URL
 * state, i18n, a11y, responsive/theme, security, concurrency, persistence and
 * contract drift. Only the four-state vocabulary the console actually ships is
 * asserted; where the driver has no primitive (raw CDP Network interception,
 * viewport emulation, a stack restart) the missing control is a recorded case
 * rather than an invented pass.
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SCREENS } from '../../../../packages/console-app/src/lib/manifest.ts'
import type { E2EConfig } from '../harness/config.ts'
import { ALL_SCREENS } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { admin } from '../harness/session.ts'
import type { AdminSession } from '../harness/session.ts'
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

/** Record a gap without failing the capability matrix for it. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(name, false, `FINDING: ${message}`)
}

/** Mint a one-time viewer token and leave it unconsumed. */
async function viewerToken(): Promise<string> {
  const created = await admin(stack!, '/admin/users', {
    method: 'POST', session: seed!.admin,
    body: { userName: `e2e-matrix-rail-${Date.now()}`, capability: 'viewer' },
  })
  expect(created.status, `provision viewer: HTTP ${created.status}`).toBeLessThan(400)
  const token = String((created.body as { token?: unknown } | undefined)?.token ?? '')
  expect(token.length > 0).toBe(true)
  return token
}

/** Create and redeem a one-time viewer sign-in token. */
async function viewerSession(): Promise<{ readonly token: string; readonly session: AdminSession }> {
  const created = await admin(stack!, '/admin/users', {
    method: 'POST', session: seed!.admin,
    body: { userName: `e2e-matrix-${Date.now()}`, capability: 'viewer' },
  })
  expect(created.status, `provision viewer: HTTP ${created.status}`).toBeLessThan(400)
  const token = String((created.body as { token?: unknown } | undefined)?.token ?? '')
  expect(token.length > 0).toBe(true)
  const redeemed = await admin(stack!, '/session', { method: 'POST', body: { token } })
  expect(redeemed.status, `redeem viewer: HTTP ${redeemed.status}`).toBe(200)
  const cookies = redeemed.headers.getSetCookie()
  const pair = (name: string): string => cookies.find(entry => entry.startsWith(`${name}=`))?.split(';', 1)[0] ?? ''
  return {
    token,
    session: {
      cookie: `${pair('aifudogs_admin')}; ${pair('aifudogs_csrf')}`,
      csrf: decodeURIComponent(pair('aifudogs_csrf').split('=')[1] ?? ''),
    },
  }
}

/** A read endpoint per screen, with the status a viewer is entitled to. */
const VIEWER_READS: Readonly<Record<string, readonly [string, number]>> = Object.freeze({
  overview: ['/admin/session', 200],
  egress: ['/admin/egress', 200],
  spend: ['/admin/usage/breakdown?window=1h', 200],
  cache: ['/admin/cache/economics?model=e2e', 403],
  audit: ['/admin/audit', 200],
  org: ['/admin/org/units', 200],
  keys: ['/admin/keys', 200],
  budgets: ['/admin/budgets', 200],
  'content-safety': ['/admin/guardrail', 403],
  routing: ['/admin/catalog', 403],
  'virtual-models': ['/admin/registry/virtual-models', 403],
  pricing: ['/admin/catalog', 403],
  'gateway-bundle-config': ['/admin/bundle', 403],
  'user-management': ['/admin/delegations', 200],
  // The viewer role carries credential:write in the shipped role table, so it
  // may read its own credential state (the write form is still gated).
  credential: ['/admin/credential', 200],
  plugins: ['/admin/catalog', 403],
  settings: ['/admin/settings', 200],
})

describe.skipIf(!enabled)('console E2E — capability / error / security matrix', () => {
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

  it('screen × capability matrix: every screen renders and its server gate holds', async () => {
    await check('matrix:screens-capabilities', `all ${SCREENS.length} screens render with their manifest title`, async () => {
      expect(ALL_SCREENS).toHaveLength(SCREENS.length)
      expect([...ALL_SCREENS].sort()).toEqual([...SCREENS.map(screen => screen.id)].sort())
      for (const id of ALL_SCREENS) {
        await browser!.gotoScreen(id)
        const heading = await browser!.evaluate<string>('document.querySelector("h1")?.textContent?.trim() ?? ""')
        const expected = SCREENS.find(screen => screen.id === id)?.title
        expect(heading, `screen ${id}`).toBe(expected)
      }
    })
  }, 180_000)

  it('a viewer is refused at the server on every forbidden screen read', async () => {
    await check('matrix:viewer-server-403', 'viewer sessions get 403 on policy/price reads', async () => {
      const { session } = await viewerSession()
      for (const id of ALL_SCREENS) {
        const mapping = VIEWER_READS[id]
        expect(mapping, `a read endpoint is mapped for ${id}`).toBeDefined()
        const response = await admin(stack!, mapping![0], { session })
        expect(response.status, `${id} read ${mapping![0]}`).toBe(mapping![1])
      }
    })
  }, 120_000)

  it('a viewer rail hides forbidden screens; the admin rail shows all of them', async () => {
    await check('matrix:viewer-rail', 'the rail is derived from the session capability set', async () => {
      // A separate context: redeeming the token in the admin browser would
      // replace the admin cookie and taint every later case.
      const viewer = await launchBrowser(config, stack!.base)
      try {
        const token = await viewerToken()
        await viewer.navigate(`${stack!.base}/console/overview#token=${encodeURIComponent(token)}`)
        await viewer.waitForText('Overview')
        const rail = await viewer.evaluate<string>('document.querySelector("nav")?.innerText ?? ""')
        expect(rail.includes('Gateway bundle') || rail.includes('Pricing'), 'viewer rail omits policy screens').toBe(false)
      } finally {
        await viewer.close()
      }
      const adminRail = await browser!.evaluate<string>('document.querySelector("nav")?.innerText ?? ""')
      expect(adminRail.includes('Gateway bundle') || adminRail.includes('Pricing'), 'the admin rail shows policy screens').toBe(true)
    })
  }, 150_000)

  it('error injection: 403, 500 and malformed JSON reach the named four-state vocabulary', async () => {
    await check('matrix:error-injection', 'a failed read renders a named state with a retry', async () => {
      await browser!.gotoScreen('overview')
      const expected: Readonly<Record<string, string>> = {
        forbidden: 'forbidden',
        'server-error': 'http_500',
        malformed: 'internal_error',
      }
      for (const mode of ['forbidden', 'server-error', 'malformed'] as const) {
        // A fresh page per mode: the previous mode's named error stays in the
        // React Query cache otherwise, so the assertion could read that panel.
        await browser!.gotoScreen('overview')
        await browser!.waitForText('Request pipeline')
        const installed = await browser!.evaluate<boolean>(`(() => {
          window.__matrixFetch = window.fetch
          window.fetch = async (...args) => {
            const url = String(args[0] ?? '')
            if (!url.includes('/admin/api/admin/catalog')) return window.__matrixFetch(...args)
            if (${JSON.stringify(mode)} === 'forbidden') return new Response(JSON.stringify({ error: { code: 'forbidden' } }), { status: 403, headers: { 'content-type': 'application/json' } })
            if (${JSON.stringify(mode)} === 'server-error') return new Response('broken', { status: 500 })
            return new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return true
        })()`)
        expect(installed).toBe(true)
        try {
          await check(`matrix:error-state-${mode}`, `a ${mode} catalogue response names its failure with a code and a retry`, async () => {
            const refresh = await browser!.evaluate<boolean>(`(() => {
              const button = document.querySelector('[title="Refresh"]')
              if (button === null) return false
              button.click(); return true
            })()`)
            expect(refresh, 'Overview exposes a Refresh control').toBe(true)
            const panel = await until(async () => await browser!.evaluate<{
              readonly text: string; readonly code: string; readonly retry: boolean; readonly alert: boolean
            } | undefined>(`(() => {
              const el = [...document.querySelectorAll('.state--error')].find(node =>
                [...node.querySelectorAll('.state__meta')].some(meta =>
                  (meta.textContent ?? '').toLowerCase().includes(${JSON.stringify(expected[mode]!.toLowerCase())})))
              if (el === undefined) return undefined
              return {
                text: el.textContent ?? '',
                code: [...el.querySelectorAll('.state__meta')].map(meta => meta.textContent ?? '').join(' | '),
                retry: [...el.querySelectorAll('button')].some(b => (b.textContent ?? '').includes('Retry')),
                alert: el.getAttribute('role') === 'alert',
              }
            })()`), `a named error state for ${mode}`, 15_000)
            expect(panel.alert, 'the failure is an alert, not a toast').toBe(true)
            expect(panel.code.toLowerCase(), 'the API code is named on the panel').toContain(expected[mode]!)
            expect(panel.retry, 'a Retry action is offered').toBe(true)
            expect(panel.text.toLowerCase(), 'stale numbers are named as stale').toContain('stale')
          })
        } finally {
          // Always restore the real fetch, including when the assertion fails.
          await browser!.evaluate('window.fetch = window.__matrixFetch')
        }
      }
      await browser!.gotoScreen('overview')
      await browser!.waitForText('Request pipeline')
    })
  }, 120_000)


  it('URL state: deep links, legacy aliases and query strings survive a reload', async () => {
    await check('matrix:url-state', 'a deep link renders the named screen and legacy routes resolve', async () => {
      await browser!.navigate(`${stack!.base}/console/egress?status=deny`)
      await browser!.waitForText('Guardrail decisions')
      const first = await browser!.evaluate<string>('location.search')
      await browser!.navigate(await browser!.evaluate<string>('location.href'))
      expect(await browser!.evaluate<string>('location.search')).toBe(first)
      await browser!.navigate(`${stack!.base}/console/groups`)
      await browser!.waitForText('Virtual models')
    })
  }, 120_000)


  it('a11y: skip link, focusable controls and aria-live are present', async () => {
    await check('matrix:a11y', 'keyboard-visible controls and a skip link are rendered', async () => {
      await browser!.gotoScreen('keys')
      const facts = await browser!.evaluate<{ skip: boolean; focused: boolean; live: boolean }>(`(() => {
        const skip = document.querySelector('a.skiplink[href="#view"]') !== null
        const button = document.querySelector('button')
        if (button === null) return { skip, focused: false, live: false }
        button.focus()
        return {
          skip,
          focused: document.activeElement === button,
          live: document.querySelectorAll('[aria-live]').length > 0,
        }
      })()`)
      expect(facts.skip, 'a skip link targets #view').toBe(true)
      expect(facts.focused, 'a control can take keyboard focus').toBe(true)
      expect(facts.live, 'a live region is present').toBe(true)
      expect(browser!.exceptions()).toEqual([])
    })
  }, 120_000)


  it('security: CSRF, one-time secret and XSS in a key name', async () => {
    await check('matrix:security', 'forged writes, secret reuse and injected markup are refused', async () => {
      const forged = await admin(stack!, '/admin/guardrail', {
        method: 'PUT',
        session: { cookie: seed!.admin.cookie, csrf: 'not-the-csrf' },
        body: {},
      })
      expect(forged.status, 'a missing/duplicate CSRF token is refused').toBe(403)

      const secret = await admin(stack!, '/admin/keys', {
        method: 'POST', session: seed!.admin,
        body: {
          name: '<img src=x onerror="window.__pwned=1">', environment: 'test',
          principalId: 'e2e-xss', operations: ['All'], virtualModels: ['grp_chat'],
        },
      })
      expect(secret.status).toBeLessThan(400)
      const plaintext = String((secret.body as { plaintext?: unknown } | undefined)?.plaintext ?? '')
      expect(plaintext.length > 0).toBe(true)
      await browser!.gotoScreen('keys')
      const facts = await browser!.evaluate<{ img: number; pwned: boolean; body: string }>(`(() => ({
        img: document.querySelectorAll('img[src="x"]').length,
        pwned: window.__pwned === 1,
        body: document.body.innerText,
      }))()`)
      expect(facts.img, 'the name is escaped, not parsed as markup').toBe(0)
      expect(facts.pwned, 'no injected handler ran').toBe(false)
      expect(facts.body.includes(plaintext), 'the plaintext is never re-readable').toBe(false)
    })
  }, 120_000)

  it('concurrency: a duplicate write is refused, not silently overwritten', async () => {
    await check('matrix:concurrency', 'two writes to one id produce a defined conflict', async () => {
      const first = await admin(stack!, '/admin/budgets/tags', {
        method: 'POST', session: seed!.admin, body: { id: 'e2e-matrix-race', name: 'first' },
      })
      expect(first.status).toBeLessThan(400)
      const second = await admin(stack!, '/admin/budgets/tags', {
        method: 'POST', session: seed!.admin, body: { id: 'e2e-matrix-race', name: 'second' },
      })
      expect(second.status, 'the duplicate id is refused').toBeGreaterThanOrEqual(400)
      const listed = await admin(stack!, '/admin/budgets/tags', { session: seed!.admin })
      const tags = Array.isArray(listed.body) ? listed.body as readonly any[] : (listed.body as { tags?: readonly any[] })?.tags ?? []
      expect(tags.filter(row => row?.id === 'e2e-matrix-race').length).toBe(1)
    })
  }, 120_000)

  it('contract drift: every manifest endpoint is named in the console client', async () => {
    await check('matrix:contract-drift', 'no screen points at an endpoint the client does not declare', async () => {
      const source = [
        readFileSync(new URL('../../../../packages/console-app/src/lib/api.ts', import.meta.url), 'utf8'),
        readFileSync(new URL('../../../../packages/console-app/src/lib/generated/operations.ts', import.meta.url), 'utf8'),
      ].join('\n')
      for (const screen of SCREENS) {
        for (const endpoint of screen.endpoints) {
          const suffix = endpoint.replace(/^\/admin\/api/, '')
          expect(source.includes(suffix), `${screen.id}: ${suffix} is declared`).toBe(true)
        }
      }
    })
  }, 30_000)

})
