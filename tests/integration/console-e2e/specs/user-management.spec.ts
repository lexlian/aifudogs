// SPDX-License-Identifier: Apache-2.0
/**
 * L4 operator journey: console user provisioning (plan §11.1, §10, §15.1).
 *
 * The whole act is driven through UserManagement.tsx: gate the control, fill
 * the create-user dialog (including a scoped unit), assert the single
 * `POST /admin/users` produced every row, read the one-time token once, redeem
 * it, refuse the replay, revoke the user, revoke one delegation, then check the
 * administrative trail. The UI drives the first per-grant revocation; the admin
 * API is used for arrangement, the idempotent retry contract, and assertions
 * the console cannot show (response status, SCIM row, bundle generation).
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { AdminSession } from '../harness/session.ts'
import { admin } from '../harness/session.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { appendCase } from '../harness/report.ts'
import { chromePath, until } from '../../helpers/cdp.ts'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined

const OPERATOR = 'e2e-op-user'
const VIEWER = 'e2e-view-user'
const DELEGATE = 'e2e-plain-delegate'
const USER_POSTS = '__e2eUserPosts'

let config: E2EConfig
let stack: Stack | undefined
let browser: BrowserDriver | undefined
let seed: SeedResult | undefined
/** The cookie session minted by the one-time token, revoked later in the journey. */
let redeemedSession: AdminSession | undefined

type Json = Record<string, unknown>

/** Narrow an unknown JSON value without claiming a shape it does not have. */
function objectOf(value: unknown): Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
}

function arrayOf(value: unknown): readonly Json[] {
  return Array.isArray(value) ? value as Json[] : []
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * SCIM listing moved off the admin API: GET /admin/api/admin/scim/Users is a
 * retired 410 that names `/scim`, which needs the provisioning bearer token.
 */
function scimUsers(stack: Stack) {
  return admin(stack, `${stack.base}/scim/Users`, {
    token: process.env['AIFUDOGS_SCIM_TOKEN'] ?? 'e2e-scim',
  })
}

/** Record every case — pass or fail — next to the vitest assertion. */
async function scenario(name: string, run: () => Promise<string>): Promise<void> {
  let passed = false
  let detail = ''
  try {
    detail = await run()
    passed = true
  } catch (error) {
    await captureFailure(browser, name)
    detail = error instanceof Error ? error.message : String(error)
    throw error
  } finally {
    await appendCase(name, passed, detail)
  }
}

/** A form field whose value gates a dialog's footer button. */
interface DialogField {
  readonly selector: string
  readonly value: string
  /** `true` for a `<select>` (change event), otherwise an input event. */
  readonly select?: boolean
}

/**
 * Submit the footer button of the dialog that owns `anchor`, even when React
 * re-renders the form out from under a plain fill-then-click.
 *
 * The create-user dialog re-seeds its fields in an effect whenever the org
 * root changes, and the unit picker is a second open dialog — so a value
 * filled in one CDP round trip can be cleared before the click arrives in the
 * next. This helper keeps the controlling fields re-applied **inside the same
 * page-side poll** that waits for the button, then clicks in the same
 * synchronous block that observes it enabled. No gap between wait and click.
 */
async function clickDialogButton(
  driver: BrowserDriver,
  anchor: string,
  kind: 'primary' | 'danger' = 'primary',
  label = 'dialog submit',
  fields: readonly DialogField[] = [],
): Promise<void> {
  const buttonSelector = kind === 'danger' ? '.btn--danger' : '.btn--primary'
  const ok = await driver.evaluate<boolean>(`new Promise(resolve => {
    const deadline = Date.now() + 20000
    const fields = ${JSON.stringify(fields)}
    const tick = () => {
      try {
        const dialog = document.querySelector(${JSON.stringify(anchor)})?.closest('dialog')
        const button = dialog?.querySelector('.modal__foot ${buttonSelector}')
        if (button instanceof HTMLButtonElement) {
          for (const field of fields) {
            const input = dialog?.querySelector(field.selector)
            if (!(input instanceof HTMLInputElement)
              && !(input instanceof HTMLSelectElement)
              && !(input instanceof HTMLTextAreaElement)) continue
            const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype
              : input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
            const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
            setter?.call(input, field.value)
            input.dispatchEvent(new Event(field.select === true ? 'change' : 'input', { bubbles: true }))
          }
          if (!button.disabled) {
            button.click()
            return resolve(true)
          }
        }
      } catch { /* a render swapped a node; retry on the next tick */ }
      if (Date.now() > deadline) return resolve(false)
      setTimeout(tick, 50)
    }
    tick()
  })`)
  expect(ok, label).toBe(true)
}

/** Record a product defect without hiding the rest of the flow. */
async function finding(name: string, message: string): Promise<void> {
  await captureFailure(browser, name)
  await appendCase(name, false, `FINDING: ${message}`)
}

/** Poll inside the page: the spec never sleeps, it waits for observable state. */
async function untilExpression(driver: BrowserDriver, expression: string, label: string): Promise<void> {
  const ok = await driver.evaluate<boolean>(`new Promise(resolve => {
    const deadline = Date.now() + 20000
    const tick = () => {
      let value = false
      try { value = Boolean(${expression}) } catch { value = false }
      if (value) return resolve(true)
      if (Date.now() > deadline) return resolve(false)
      setTimeout(tick, 50)
    }
    tick()
  })`)
  expect(ok, label).toBe(true)
}

/** Count the exact writes the browser sent for one path (never a guessed count). */
async function captureWrites(driver: BrowserDriver, path: string): Promise<void> {
  await driver.evaluate(`(() => {
    window[${JSON.stringify(USER_POSTS)}] = []
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if ((init?.method ?? 'GET').toUpperCase() === 'POST' && String(url).includes(${JSON.stringify(path)})) {
        window[${JSON.stringify(USER_POSTS)}].push(String(url))
      }
      return original(input, init)
    }
    return true
  })()`)
}

async function writeCount(driver: BrowserDriver): Promise<number> {
  return await driver.evaluate<number>(`(window[${JSON.stringify(USER_POSTS)}] ?? []).length`)
}

/** Choose a subtree through the real UnitPicker dialog. */
async function pickUnit(driver: BrowserDriver, name: string): Promise<void> {
  await driver.clickButton('Choose unit…')
  await untilExpression(driver, 'Boolean(document.querySelector("dialog[open] input[role=combobox]"))', `the unit picker for ${name}`)
  await driver.fill('dialog[open] input[role="combobox"]', name)
  await untilExpression(
    driver,
    `[...document.querySelectorAll('[role="option"]')].some(option => (option.textContent || '').includes(${JSON.stringify(name)}))`,
    `the unit search result ${name}`,
  )
  const picked = await driver.evaluate<boolean>(`(() => {
    const option = [...document.querySelectorAll('[role="option"]')]
      .find(entry => (entry.textContent || '').includes(${JSON.stringify(name)}))
    if (option === undefined) return false
    option.click()
    return true
  })()`)
  expect(picked, `picking unit ${name}`).toBe(true)
  await untilExpression(
    driver,
    `Boolean(document.querySelector('#newUserScope')?.value?.includes(${JSON.stringify(name)}))`,
    `the chosen scope path for ${name}`,
  )
}

/**
 * The create-user act, entirely in the rendered console. `unit` is optional:
 * an omitted unit leaves the org root, which the client leaves out of the body.
 * When `capturePath` is given the fetch counter is installed after navigation
 * but before the submit, so it cannot be reset by a page load.
 */
async function createUserViaUi(driver: BrowserDriver, input: {
  readonly login: string
  readonly display: string
  readonly role: 'admin' | 'operator' | 'viewer'
  readonly unit?: string
  readonly capturePath?: string
}): Promise<string> {
  await driver.gotoScreen('user-management')
  await driver.clickButton('Create user')
  await driver.waitForText('One write creates the identity')
  if (input.capturePath !== undefined) await captureWrites(driver, input.capturePath)
  await driver.fill('#newUserLogin', input.login)
  await driver.fill('#newUserDisplay', input.display)
  await driver.select('#newUserRole', input.role)
  if (input.unit !== undefined) await pickUnit(driver, input.unit)

  // Scope to the dialog that owns #newUserLogin: the unit picker is a second
  // open dialog and its primary button is not the submit. The helper re-fills
  // the controlling fields on every poll so a React re-seed of the dialog (or
  // a late org-root query result) cannot leave the submit disabled at click
  // time — the failure mode of the create/revoke fragment journey.
  await clickDialogButton(driver, '#newUserLogin', 'primary', 'the create-user submit', [
    { selector: '#newUserLogin', value: input.login },
    ...(input.display === undefined ? [] : [{ selector: '#newUserDisplay', value: input.display }]),
    { selector: '#newUserRole', value: input.role, select: true },
  ])
  await driver.waitForText('One-time sign-in token')
  const token = await driver.evaluate<string>('document.querySelector("#createdUserToken")?.value ?? ""')
  expect(token.length, 'a one-time token was shown').toBeGreaterThan(0)
  return token
}

/** Exchange a one-time token for the cookie session used by API assertions. */
async function redeemSession(stack: Stack, token: string): Promise<AdminSession> {
  const response = await admin(stack, '/session', { method: 'POST', body: { token } })
  expect(response.status, 'the one-time token redeems into a live session').toBe(200)
  const cookies = new Map<string, string>()
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';', 1)[0] ?? ''
    const index = pair.indexOf('=')
    if (index > 0) cookies.set(pair.slice(0, index), decodeURIComponent(pair.slice(index + 1)))
  }
  const id = cookies.get('aifudogs_admin')
  const csrf = cookies.get('aifudogs_csrf')
  expect(id, 'the redemption minted a session cookie').toBeDefined()
  expect(csrf, 'the redemption minted a csrf cookie').toBeDefined()
  return {
    cookie: `aifudogs_admin=${encodeURIComponent(id!)}; aifudogs_csrf=${encodeURIComponent(csrf!)}`,
    csrf: csrf!,
  }
}

/** Revoke a user from its row: type the principal id, then confirm. */
async function revokeViaUi(driver: BrowserDriver, principal: string): Promise<string> {
  await driver.gotoScreen('user-management')
  await driver.waitForText(principal)
  const opened = await driver.evaluate<boolean>(`(() => {
    const row = [...document.querySelectorAll('tr')]
      .find(entry => (entry.textContent || '').includes(${JSON.stringify(principal)}))
    const button = [...(row?.querySelectorAll('button') ?? [])]
      .find(candidate => candidate.getAttribute('aria-label') === 'Revoke user')
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false
    button.click()
    return true
  })()`)
  expect(opened, `the Revoke user button for ${principal}`).toBe(true)
  await driver.waitForText('Type the principal id to confirm')
  expect(await driver.evaluate<string>('document.querySelector("#confirmPrincipal")?.placeholder ?? ""'))
    .toBe('Type the principal id to confirm')
  await driver.fill('#confirmPrincipal', principal)
  // Re-type the principal on every poll: the confirmation enables its button
  // only on an exact match, and the row query can re-render mid-dialog.
  await clickDialogButton(driver, '#confirmPrincipal', 'danger', 'the Revoke user confirmation', [
    { selector: '#confirmPrincipal', value: principal },
  ])
  // The toast prefixes the principal id; read it rather than guessing, so a
  // server refusal is visible in the failure detail instead of a bare timeout.
  return await until(async () => {
    const text = await driver.evaluate<string>('[...document.querySelectorAll(".toast")].map(node => node.textContent ?? "").join(" | ")')
    return text.length > 0 ? text : undefined
  }, 'the revoke toast')
}

/** Revoke exactly one grant from its row, never the principal behind it. */
async function revokeDelegationViaUi(driver: BrowserDriver, input: {
  readonly principal: string
  readonly delegationId: string
  readonly role: string
  readonly scope: string
}): Promise<{ readonly toast: string; readonly response: Json }> {
  await driver.gotoScreen('user-management')
  await driver.waitForText(input.principal)
  // Capture the mutation's own response. The DELETE reports the compiled
  // bundle's gen_… id, while GET /admin/policy/bundle reports the signed
  // projection's sha256:… generation; the retry must match the former.
  await driver.evaluate(`(() => {
    window.__e2eDelegationDelete = undefined
    const original = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const response = await original(input, init)
      const url = typeof input === 'string' ? input : (input && input.url) || ''
      if ((init?.method ?? 'GET').toUpperCase() === 'DELETE'
        && String(url).includes('/admin/api/admin/delegations/')) {
        void response.clone().json().then(body => { window.__e2eDelegationDelete = body }).catch(() => {})
      }
      return response
    }
    return true
  })()`)
  const opened = await driver.evaluate<boolean>(`(() => {
    const row = [...document.querySelectorAll('tr')].find(entry => {
      const value = entry.textContent || ''
      return value.includes(${JSON.stringify(input.principal)})
        && value.includes(${JSON.stringify(input.role)})
        && value.includes(${JSON.stringify(input.scope)})
    })
    const button = [...(row?.querySelectorAll('button') ?? [])]
      .find(candidate => candidate.getAttribute('aria-label') === 'Revoke delegation')
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false
    button.click()
    return true
  })()`)
  expect(opened, `the Revoke delegation button for ${input.delegationId}`).toBe(true)
  await driver.waitForText('The user account and other delegations are unchanged')
  const field = await driver.evaluate<{ placeholder: string; value: string }>(`(() => {
    const input = document.querySelector('#confirmDelegation')
    return input instanceof HTMLInputElement
      ? { placeholder: input.placeholder, value: input.value }
      : { placeholder: '', value: '' }
  })()`)
  expect(field.placeholder, 'the delegation confirmation does not prefill the id').toBe('Type the delegation id to confirm')
  expect(field.value).toBe('')
  await driver.fill('#confirmDelegation', input.delegationId)
  await clickDialogButton(driver, '#confirmDelegation', 'danger', 'the Revoke delegation confirmation', [
    { selector: '#confirmDelegation', value: input.delegationId },
  ])
  const toast = await until(async () => {
    const text = await driver.evaluate<string>('[...document.querySelectorAll(".toast")].map(node => node.textContent ?? "").join(" | ")')
    return text.includes('Delegation ' + input.delegationId + ' revoked') ? text : undefined
  }, 'the delegation revoke toast')
  const response = await until(async () => await driver.evaluate<Json | undefined>(
    'window.__e2eDelegationDelete',
  ), 'the delegation DELETE response')
  return { toast, response }
}

/** A generation/version marker, read only when the bundle actually reports one. */
function generationOf(value: unknown): string | undefined {
  const body = objectOf(value)
  for (const key of ['generation', 'version', 'revision', 'seq']) {
    const candidate = body[key]
    if (typeof candidate === 'number' || typeof candidate === 'string') return String(candidate)
  }
  return undefined
}

/** Open a screen with URL filters; `since` has no form control, only URL state. */
async function gotoFiltered(driver: BrowserDriver, search: string): Promise<void> {
  await driver.navigate(`${stack!.base}/console/user-management?${search}`)
  await driver.waitForText('Users & roles')
}

describe.skipIf(!enabled)('console E2E — user management / provisioning', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    stack = await startStack(config)
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    await browser.signIn(stack.adminToken)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('enables Create user only with org:write and scim:write', async () => {
    await scenario('user-management:create:gate:admin', async () => {
      await browser!.gotoScreen('user-management')
      const state = await browser!.evaluate<{ disabled: boolean; title: string }>(`(() => {
        const button = [...document.querySelectorAll('button')]
          .find(entry => (entry.textContent || '').trim().includes('Create user'))
        return button === undefined
          ? { disabled: true, title: 'no button' }
          : { disabled: button.disabled, title: button.title }
      })()`)
      expect(state.title).toBe('Create a user, grant a console role and show a one-time sign-in token')
      expect(state.disabled, 'the bootstrap admin holds both capabilities').toBe(false)
      return `enabled with title "${state.title}"`
    })
  })

  it('provisions the SCIM user, delegation and signed bundle with one POST /admin/users', async () => {
    await scenario('user-management:create:one-write', async () => {
      const before = await admin(stack!, '/admin/policy/bundle', { session: seed!.admin })
      expect(before.status, 'a policy bundle is compiled at startup').toBe(200)
      const beforeGeneration = generationOf(before.body)

      const token = await createUserViaUi(browser!, {
        login: OPERATOR,
        display: 'E2E Operator',
        role: 'operator',
        capturePath: '/admin/users',
      })
      expect(await writeCount(browser!), 'exactly one write provisions the whole act').toBe(1)

      const users = await scimUsers(stack!)
      expect(users.status).toBe(200)
      const scimRows = arrayOf(users.body)
        .concat(arrayOf(objectOf(users.body)['Resources']))
        .concat(arrayOf(objectOf(users.body)['users']))
      const scimUser = scimRows.find(row => text(row['userName']) === OPERATOR)
      expect(scimUser, 'a SCIM identity was created').toBeDefined()
      expect(text(scimUser!['displayName'])).toBe('E2E Operator')

      const delegations = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      expect(delegations.status).toBe(200)
      const delegation = arrayOf(delegations.body).find(row => text(row['principalId']) === OPERATOR)
      expect(delegation, 'a delegation binds the new principal to the role').toBeDefined()
      expect(text(delegation!['capability'])).toBe('operator')

      const after = await admin(stack!, '/admin/policy/bundle', { session: seed!.admin })
      expect(after.status).toBe(200)
      const afterGeneration = generationOf(after.body)
      expect(beforeGeneration, 'the bundle names a generation before the write').toBeDefined()
      expect(afterGeneration, 'the bundle names a generation after the write').toBeDefined()
      expect(afterGeneration, 'the role was recompiled into a new signed bundle').not.toBe(beforeGeneration)

      await browser!.waitForText(OPERATOR)
      await browser!.clickButton('Done')
      return `scim=${text(scimUser!['id'])}, delegation=${text(delegation!['id'])}, bundle ${beforeGeneration} -> ${afterGeneration}, tokenLen=${token.length}`
    })
  })

  it('shows the one-time token once and never in a later DOM or API response', async () => {
    await scenario('user-management:token:once', async () => {
      const login = `${OPERATOR}-token`
      const token = await createUserViaUi(browser!, {
        login,
        display: 'E2E Token',
        role: 'viewer',
      })
      const open = await browser!.evaluate<string>(`(() => {
        const dialog = [...document.querySelectorAll('dialog[open]')]
          .find(entry => (entry.querySelector('.modal__title')?.textContent || '').includes('One-time sign-in token'))
        return dialog === undefined ? '' : dialog.textContent || ''
      })()`)
      expect(open).toContain(login)
      expect(open).toContain('viewer')
      expect(open).toContain('org-wide')
      expect(open).toContain('Expires')
      // The token lives in a read-only input, so it is not part of the
      // dialog's innerText; assert the field value instead.
      const shown = await browser!.evaluate<string>('document.querySelector("#createdUserToken")?.value ?? ""')
      expect(shown, 'the one-time token is in the transient field').toBe(token)

      await browser!.clickButton('Done')
      await untilExpression(browser!, 'document.querySelector("#createdUserToken") === null', 'the token dialog is closed')
      expect((await browser!.bodyText()).includes(token), 'the token is gone from the DOM').toBe(false)

      const later = [
        await scimUsers(stack!),
        await admin(stack!, '/admin/delegations', { session: seed!.admin }),
        await admin(stack!, '/admin/audit?limit=100', { session: seed!.admin }),
      ]
      for (const [index, response] of later.entries()) {
        expect(response.status, `later response ${index}`).toBe(200)
        expect(JSON.stringify(response.body).includes(token), `later response ${index} must not echo the token`).toBe(false)
      }
      return `token ${token.slice(0, 12)}… shown once, absent after close`
    })
  })

  it('redeems once, refuses a replay, and gates create-user behind scim:write', async () => {
    await scenario('user-management:redeem:atomic', async () => {
      const login = `${OPERATOR}-redeem`
      const token = await createUserViaUi(browser!, {
        login,
        display: 'E2E Redeem',
        role: 'operator',
      })
      await browser!.clickButton('Done')

      const first = await admin(stack!, '/session', { method: 'POST', body: { token } })
      expect(first.status, 'the token redeems into a real session').toBe(200)
      const replay = await admin(stack!, '/session', { method: 'POST', body: { token } })
      expect(replay.status, 'consume is atomic: the second redemption fails').toBeGreaterThanOrEqual(400)

      const cookies = new Map<string, string>()
      for (const header of first.headers.getSetCookie()) {
        const pair = header.split(';', 1)[0] ?? ''
        const index = pair.indexOf('=')
        if (index > 0) cookies.set(pair.slice(0, index), decodeURIComponent(pair.slice(index + 1)))
      }
      const id = cookies.get('aifudogs_admin')
      const csrf = cookies.get('aifudogs_csrf')
      expect(id, 'the redemption minted a session cookie').toBeDefined()
      expect(csrf, 'the redemption minted a csrf cookie').toBeDefined()
      redeemedSession = {
        cookie: `aifudogs_admin=${encodeURIComponent(id!)}; aifudogs_csrf=${encodeURIComponent(csrf!)}`,
        csrf: csrf!,
      }

      const read = await admin(stack!, '/admin/session', { session: redeemedSession })
      expect(read.status, 'the redeemed cookie is a live session').toBe(200)
      const capabilities = arrayOf(objectOf(read.body)['capabilities']).map(entry => text(entry))
      expect(capabilities).toContain('org:write')
      expect(capabilities, 'operator deliberately lacks scim:write').not.toContain('scim:write')

      const forbidden = await admin(stack!, '/admin/users', {
        method: 'POST',
        session: redeemedSession,
        body: { userName: `${login}-must-not-exist`, capability: 'viewer' },
      })
      expect(forbidden.status, 'the server refuses provisioning without scim:write').toBe(403)

      return `first=${first.status}, replay=${replay.status}, caps=${capabilities.join(',')}, create=${forbidden.status}`
    })
  })

  it('redeems a scoped viewer through the console fragment and limits its scope', async () => {
    await scenario('user-management:redeem:fragment', async () => {
      const team = seed!.units.find(unit => unit.name === 'e2e-team')
      expect(team, 'the baseline seeded a team unit').toBeDefined()

      const token = await createUserViaUi(browser!, {
        login: VIEWER,
        display: 'E2E Viewer',
        role: 'viewer',
        unit: team!.name,
        capturePath: '/admin/users',
      })
      expect(await writeCount(browser!), 'the scoped act is still one write').toBe(1)

      const delegations = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      const grant = arrayOf(delegations.body).find(entry => text(entry['principalId']) === VIEWER)
      expect(text(grant?.['scopeUnitId']), 'the chosen unit, not the org root, is the scope').toBe(team!.id)
      expect(text(grant?.['capability'])).toBe('viewer')

      // Before redemption the one-time token is itself a stored session: the
      // bearer read proves the claims carried by the token, without consuming it.
      const claims = await admin(stack!, '/admin/session', { token })
      expect(claims.status).toBe(200)
      expect(arrayOf(objectOf(claims.body)['roles']).map(entry => text(entry))).toContain('viewer')
      const scope = objectOf(claims.body)['scope']
      expect(JSON.stringify(scope)).toContain(team!.name)

      const catalogRead = await admin(stack!, '/admin/catalog', { token })
      expect(catalogRead.status, 'viewer lacks policy:read, so the catalog is forbidden').toBe(403)

      // Redeem in a SEPARATE browser: the fragment exchange replaces that
      // context's cookie, and every later case needs the admin cookie intact.
      const viewer = await launchBrowser(config, stack!.base)
      let replayStatus = 0
      try {
        // Redeem through the real console fragment: the SPA erases it before
        // the exchange, so a reload cannot replay the token.
        await viewer.navigate(`${stack!.base}/console/overview#token=${encodeURIComponent(token)}`)
        await viewer.waitForText('Overview')
        const hash = await viewer.evaluate<string>('window.location.hash')
        expect(hash, 'the fragment was erased before redemption').toBe('')

        const replay = await admin(stack!, '/session', { method: 'POST', body: { token } })
        replayStatus = replay.status
        expect(replay.status, 'the fragment redemption consumed the token').toBeGreaterThanOrEqual(400)

        await viewer.gotoScreen('user-management')
        const scoped = await viewer.evaluate<{ disabled: boolean; title: string }>(`(() => {
          const button = [...document.querySelectorAll('button')]
            .find(entry => (entry.textContent || '').trim().includes('Create user'))
          return button === undefined ? { disabled: true, title: 'no button' } : { disabled: button.disabled, title: button.title }
        })()`)
        expect(scoped.disabled, 'a viewer cannot provision a user').toBe(true)
        expect(scoped.title, 'the UI names both missing capabilities').toBe('needs org:write and scim:write')
        // A scoped viewer resolves the grant's scope to the unit id; the
        // human name may not be in its narrowed org list. `gotoScreen` only
        // waits for the h1, so handshake on the label itself — a one-shot
        // bodyText() read here loses the race with the narrowed org tree.
        const viewerText = await until(async () => {
          const text = await viewer.bodyText()
          return text.includes(team!.name) || text.includes(team!.id) ? text : undefined
        }, `the scoped unit label for ${team!.name}`, 20_000).catch(() => '')
        expect(
          viewerText.includes(team!.name) || viewerText.includes(team!.id),
          `a scoped viewer sees its unit (body: ${viewerText.slice(0, 300)})`,
        ).toBe(true)

        await viewer.gotoScreen('content-safety')
        await viewer.waitForText('policy:read')
        expect(await viewer.bodyText()).toContain('not available to your session')
      } finally {
        await viewer.close()
      }
      await browser!.clickButton('Done')

      return `scope=${JSON.stringify(scope)}, catalog=${catalogRead.status}, replay=${replayStatus}, viewer gated`
    })
  })

  it('creates and filters delegations and shows user detail through the UI', async () => {
    await scenario('user-management:delegation:filters', async () => {
      await browser!.gotoScreen('user-management')
      await browser!.clickButton('Delegate')
      await browser!.waitForText('This grants console authority, not data-plane access')
      await browser!.fill('#delegatePrincipal', DELEGATE)
      await browser!.select('#delegateRole', 'viewer')
      await clickDialogButton(browser!, '#delegatePrincipal', 'primary', 'the Create delegation submit', [
        { selector: '#delegatePrincipal', value: DELEGATE },
        { selector: '#delegateRole', value: 'viewer', select: true },
      ])
      await browser!.waitForText('Delegation created')
      await browser!.waitForText(DELEGATE)

      // q filters on principal or scope label; status is the role cut.
      await browser!.fill('#delegationSearch', DELEGATE)
      await untilExpression(browser!, 'document.body.innerText.includes("1 of")', 'the q filter reduces the grants')
      expect(await browser!.bodyText()).toContain(DELEGATE)
      await browser!.select('#delegationRoleFilter', 'viewer')
      expect(await browser!.bodyText()).toContain(DELEGATE)
      await browser!.select('#delegationRoleFilter', 'admin')
      await untilExpression(browser!, 'document.body.innerText.includes("No delegation matches that filter")', 'the status filter excludes a viewer')
      await browser!.clickButton('Clear filter')

      // URL state is the only home of since/limit; the other filters are forms.
      const since = new Date(Date.now() - 60_000).toISOString()
      await gotoFiltered(browser!, [
        `q=${encodeURIComponent(DELEGATE)}`,
        'status=viewer',
        'actor=admin',
        `target=${encodeURIComponent(DELEGATE)}`,
        `since=${encodeURIComponent(since)}`,
        'limit=25',
      ].join('&'))
      expect(await browser!.evaluate<string>('document.querySelector("#delegationSearch")?.value ?? ""')).toBe(DELEGATE)
      expect(await browser!.evaluate<string>('document.querySelector("#delegationRoleFilter")?.value ?? ""')).toBe('viewer')
      expect(await browser!.evaluate<string>('document.querySelector("select[aria-label=\\"Rows to return\\"]")?.value ?? ""')).toBe('25')

      const audit = await admin(stack!, `/admin/audit?actor=admin&target=${encodeURIComponent(DELEGATE)}&since=${encodeURIComponent(since)}&limit=25`, { session: seed!.admin })
      expect(audit.status, 'the filtered administrative trail is readable').toBe(200)
      expect(await browser!.bodyText()).toContain('Administrative trail')

      const opened = await browser!.evaluate<boolean>(`(() => {
        const row = [...document.querySelectorAll('tr')]
          .find(entry => (entry.textContent || '').includes(${JSON.stringify(DELEGATE)}))
        const label = row?.getAttribute('aria-label') ?? ''
        if (label.length === 0) return false
        document.querySelector('[aria-label=' + JSON.stringify(label) + ']')?.click()
        return true
      })()`)
      expect(opened, 'a delegation row opens its detail drawer').toBe(true)
      await browser!.waitForText(`Delegation — ${DELEGATE}`)
      await browser!.clickButton('Close')

      return `q/status/actor/target/since/limit applied, audit=${audit.status}, detail opened`
    })
  })

  it('revokes one delegation, recompiles policy, ends its sessions and makes repeat DELETE a no-op', async () => {
    await scenario('user-management:delegation:revoke', async () => {
      const login = 'e2e-delegation-revoke'
      const token = await createUserViaUi(browser!, {
        login,
        display: 'E2E Delegation Revoke',
        role: 'operator',
      })
      await browser!.clickButton('Done')
      const live = await redeemSession(stack!, token)
      const beforeSession = await admin(stack!, '/admin/session', { session: live })
      expect(beforeSession.status, 'the grant target has a live console session').toBe(200)

      // Give the same identity a second grant. The revocation must remove only
      // the operator row selected in the table, not this viewer assignment.
      await browser!.gotoScreen('user-management')
      await browser!.clickButton('Delegate')
      await browser!.waitForText('This grants console authority, not data-plane access')
      await browser!.fill('#delegatePrincipal', login)
      await browser!.select('#delegateRole', 'viewer')
      await clickDialogButton(browser!, '#delegatePrincipal', 'primary', 'the second delegation submit', [
        { selector: '#delegatePrincipal', value: login },
        { selector: '#delegateRole', value: 'viewer', select: true },
      ])
      await browser!.waitForText('Delegation created')

      const listed = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      expect(listed.status).toBe(200)
      const grants = arrayOf(listed.body).filter(entry => text(entry['principalId']) === login)
      const removed = grants.find(entry => text(entry['capability']) === 'operator')
      const retained = grants.find(entry => text(entry['capability']) === 'viewer')
      expect(text(removed?.['id']), 'the operator grant has an id to confirm').not.toBe('')
      expect(text(retained?.['id']), 'the viewer grant is a separate row').not.toBe('')

      const before = await admin(stack!, '/admin/policy/bundle', { session: seed!.admin })
      expect(before.status).toBe(200)
      const beforeGeneration = generationOf(before.body)
      const { toast, response: firstDelete } = await revokeDelegationViaUi(browser!, {
        principal: login,
        delegationId: text(removed!['id']),
        role: 'operator',
        scope: 'org-wide',
      })
      expect(toast).toContain('the policy bundle was recompiled')
      expect(toast).toContain('live sessions ended')
      expect(firstDelete).toMatchObject({
        deleted: true,
        delegationId: text(removed!['id']),
        bundle: { generation: expect.stringMatching(/^gen_/), version: expect.any(Number) },
      })

      const next = await admin(stack!, '/admin/session', { session: live })
      expect(next.status, 'delegation revocation invalidates the principal’s live session').toBe(401)
      const after = await admin(stack!, '/admin/policy/bundle', { session: seed!.admin })
      expect(after.status).toBe(200)
      expect(generationOf(after.body), 'the signed policy bundle was recompiled').not.toBe(beforeGeneration)

      const repeated = await admin(stack!, `/admin/delegations/${encodeURIComponent(text(removed!['id']))}`, {
        method: 'DELETE', session: seed!.admin,
      })
      expect(repeated.status, 'repeating the same DELETE is a successful no-op').toBe(200)
      expect(repeated.body).toMatchObject({
        deleted: false,
        delegationId: text(removed!['id']),
        bundle: firstDelete['bundle'],
      })
      const afterRepeat = await admin(stack!, '/admin/policy/bundle', { session: seed!.admin })
      expect(afterRepeat.status).toBe(200)
      expect(generationOf(afterRepeat.body), 'an idempotent retry does not recompile policy').toBe(generationOf(after.body))

      const remaining = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      expect(remaining.status).toBe(200)
      const rows = arrayOf(remaining.body).filter(entry => text(entry['principalId']) === login)
      expect(rows.map(entry => text(entry['id']))).toEqual([text(retained!['id'])])
      expect(text(rows[0]?.['principalStatus']), 'delegation revocation does not revoke the identity').toBe('active')

      const users = await scimUsers(stack!)
      const all = arrayOf(users.body).concat(arrayOf(objectOf(users.body)['Resources']))
      const scimUser = all.find(entry => text(entry['userName']) === login)
      expect(scimUser?.['active'], 'the directory identity remains active').toBe(true)

      const target = `delegation:${text(removed!['id'])}`
      const trail = await admin(stack!, `/admin/audit?target=${encodeURIComponent(target)}&limit=25`, { session: seed!.admin })
      expect(trail.status).toBe(200)
      const write = arrayOf(objectOf(trail.body)['entries']).find(entry => text(entry['target']) === target)
      expect(write, 'the audit names both the actor and the removed grant').toMatchObject({
        actor: 'admin',
        action: 'org:write:org',
        target,
        outcome: 'allow',
      })
      return `delegation=${target}, bundle ${String(beforeGeneration)} -> ${String(generationOf(after.body))}, session=${next.status}, repeat=${repeated.status}/deleted=false, retained=${text(retained!['id'])}, scimActive=true`
    })
  })

  it('revokes the user through the UI, keeps the role and ends its sessions', async () => {
    await scenario('user-management:revoke:ui', async () => {
      expect(redeemedSession, 'a session was redeemed to revoke').toBeDefined()
      const toast = await revokeViaUi(browser!, `${OPERATOR}-redeem`)
      expect(toast, `the revoke outcome: ${toast}`).toContain('Role assignments are unchanged')

      const next = await admin(stack!, '/admin/session', { session: redeemedSession! })
      // Revocation deletes the session row, so authentication fails before
      // authorization and the API answers 401 (not 403).
      expect(next.status, 'a revoked session no longer authenticates').toBe(401)

      const delegations = await admin(stack!, '/admin/delegations', { session: seed!.admin })
      const row = arrayOf(delegations.body).find(entry => text(entry['principalId']) === `${OPERATOR}-redeem`)
      expect(text(row?.['capability']), 'the role assignment is not rewritten').toBe('operator')
      expect(text(row?.['principalStatus']), 'the principal status is the revocation').toBe('revoked')

      const users = await scimUsers(stack!)
      const all = arrayOf(users.body).concat(arrayOf(objectOf(users.body)['Resources']))
      const scimUser = all.find(entry => text(entry['userName']) === `${OPERATOR}-redeem`)
      expect(scimUser?.['active'], 'offboarding disables the directory account').toBe(false)

      const trail = await admin(stack!, '/admin/audit', { session: seed!.admin })
      expect(trail.status).toBe(200)
      const entries = arrayOf(objectOf(trail.body)['entries'])
      const write = entries.find(entry => JSON.stringify(entry).includes(`${OPERATOR}-redeem`))
      if (write === undefined) {
        await finding('user-management:revoke-trail',
          'the user revoke left no administrative-trail row naming the principal')
      }
      return `next=${next.status}, role=${text(row?.['capability'])}, principalStatus=${text(row?.['principalStatus'])}, scimActive=false, trail=${text(write?.['action']) || 'none'}`
    })
  })

  it('reports no uncaught browser exceptions', async () => {
    await scenario('user-management:browser:exceptions', async () => {
      const failures = browser!.exceptions()
      expect(failures).toEqual([])
      return 'none'
    })
  })
})
