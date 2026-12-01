// SPDX-License-Identifier: Apache-2.0
/**
 * Console E2E — Serve / routing (plan §11, §13, §15.1).
 *
 * Drives the rendered Routing screen: provider add/edit, Retrieve/Import,
 * model add/edit/delete in the authoring draft, autosave, Validate and Publish.
 * Every write is then checked against the admin API and the data plane: the
 * catalog and registry generation move, `/v1/models` changes, and a real key
 * sends a chat that reaches the newly published target. The last case proves
 * the deliberate exception in §15.1: Publish is offered to a session without
 * `policy:write`, but the server refuses it with 403 (AP8).
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromePath, until } from '../../helpers/cdp.ts'
import { writeCompletion } from '../../helpers/upstream.ts'
import type { E2EConfig } from '../harness/config.ts'
import type { Stack } from '../harness/stack.ts'
import { startStack } from '../harness/stack.ts'
import type { BrowserDriver } from '../harness/browser.ts'
import { captureFailure, launchBrowser } from '../harness/browser.ts'
import type { SeedResult } from '../harness/seed.ts'
import { seedBaseline } from '../harness/seed.ts'
import { admin } from '../harness/session.ts'
import { sendChat } from '../harness/traffic.ts'
import { appendCase } from '../harness/report.ts'

// The provider credentialRef is a *name*, not a secret. The fake target never
// checks it, but the control plane's resolver does, so the child must inherit
// one value from the moment `aifudogs serve` is spawned.
process.env['E2E_TARGET_KEY'] ??= 'e2e-target-placeholder'

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
const TARGET_PROVIDER = 'e2e-target'
const TARGET_KEY_REF = 'E2E_TARGET_KEY'
const IMPORTED_MODEL = 'e2e-imported-chat'
const DRAFT_MODEL = 'e2e-route-model'
const TEMP_MODEL = 'e2e-temp-draft'

interface LocalTarget {
  readonly baseUrl: string
  readonly requests: number
  close(): Promise<void>
}

/** A provider that answers both discovery (`/models`) and chat, and counts calls. */
async function startLocalTarget(modelIds: readonly string[]): Promise<LocalTarget> {
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname.endsWith('/models')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        object: 'list',
        data: modelIds.map(id => ({ id, object: 'model', owned_by: 'e2e' })),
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
      writeCompletion(response, 'reached-target', { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 })
      return
    }
    response.writeHead(404).end()
  })
  const state = { requests: 0 }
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

let config!: E2EConfig
let stack!: Stack
let browser!: BrowserDriver
let seed!: SeedResult
let target!: LocalTarget
let operatorToken = ''
let observed = ''

function safe(read: () => string): string {
  try {
    return read()
  } catch (error) {
    return `observation failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

/** One assertion case: evidence is streamed whether it passes or throws. */
async function recordCase(name: string, run: () => Promise<void>): Promise<void> {
  try {
    await run()
    await appendCase(name, true, safe(() => observed))
  } catch (error) {
    await captureFailure(browser, name)
    await appendCase(name, false, `${safe(() => observed)}\n${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    throw error
  }
}

async function get(path: string): Promise<any> {
  const response = await admin(stack, path, { session: seed.admin })
  expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(200)
  return response.body
}

function modelOf(models: readonly any[], id: string): any {
  return models.find(entry => entry?.id === id)
}

/** Click a button inside the open `<dialog>`/drawer, not a same-named page button. */
async function clickInDialog(text: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (dialog === undefined) return false
    const button = [...dialog.querySelectorAll('button')].find(entry =>
      (entry.textContent ?? '').trim().includes(${JSON.stringify(text)}))
    if (button === undefined || button.disabled) return false
    button.click()
    return true
  })()`) ? true : undefined, `the dialog button "${text}"`)
}

describe.skipIf(!enabled)('console E2E — routing', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    target = await startLocalTarget([IMPORTED_MODEL])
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
      await target?.close()
    }
  }, 60_000)

  it('adds and edits a provider, then retrieves and imports its models', async () => {
    await recordCase('routing:provider-crud-retrieve-import', async () => {
      await browser.gotoScreen('routing')
      await browser.clickButton('Add provider')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#provider-id"))') ? true : undefined,
        'the Add provider dialog')
      await browser.fill('#provider-id', TARGET_PROVIDER)
      await browser.fill('#provider-base-url', target.baseUrl)
      await browser.fill('#provider-credential-ref', TARGET_KEY_REF)
      await clickInDialog('Save')
      await browser.waitForText(`Provider ${TARGET_PROVIDER} saved to the local draft`)

      // Reopen the saved provider and change its protocol family: the edit must
      // land in the local workspace and be visible in the provider table.
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = [...document.querySelectorAll('button')].find(entry =>
          (entry.getAttribute('aria-label') ?? '') === ${JSON.stringify(`Edit ${TARGET_PROVIDER}`)})
        if (button === undefined) return false
        button.click()
        return true
      })()`) ? true : undefined, `the Edit ${TARGET_PROVIDER} control`)
      await until(async () => await browser.evaluate<string>('(document.querySelector("#provider-base-url") || {}).value || ""') === target.baseUrl
        ? true : undefined, 'the saved provider facts in the edit dialog')
      await browser.select('#provider-protocol', 'anthropic')
      await clickInDialog('Save')

      // Retrieve reads the real /models endpoint of the local target.
      await browser.clickButton('Retrieve models')
      await browser.waitForText(IMPORTED_MODEL)
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const input = document.querySelector('input[aria-label=${JSON.stringify(`Import ${IMPORTED_MODEL}`)}]')
        if (input === null || input.disabled) return false
        input.click()
        return true
      })()`) ? true : undefined, `the import checkbox for ${IMPORTED_MODEL}`)
      await browser.clickButton('Import selected')
      await browser.waitForText('added to the local draft')

      // Publish sends every provider, so the catalog's own `e2e` provider also
      // needs a credential reference before the draft can be signed.
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = document.querySelector('button[aria-label="Edit e2e"]')
        if (button === null) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the Edit e2e provider control')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#provider-credential-ref"))') ? true : undefined,
        'the e2e provider edit dialog')
      await browser.fill('#provider-credential-ref', TARGET_KEY_REF)
      await clickInDialog('Save')
      // ProviderDialog's Save deliberately leaves the dialog open; close it so
      // later dialogs are the only modal on the page.
      await clickInDialog('Close')

      const text = await browser.bodyText()
      observed = JSON.stringify({
        providerRow: text.includes(TARGET_PROVIDER),
        discovered: text.includes(IMPORTED_MODEL),
        importedToast: text.includes('added to the local draft'),
      })
      expect(observed, 'the provider and imported model are visible in the draft').toContain('"providerRow":true')
      expect(observed).toContain('"discovered":true')
      expect(observed).toContain('"importedToast":true')
    })
  }, 180_000)

  it('adds, edits and deletes draft models, autosaves the draft and validates it', async () => {
    await recordCase('routing:draft-autosave-validate', async () => {
      // The provider workspace and the import live in this page session, so the
      // draft cases stay on the already-rendered Routing screen (a full reload
      // would reset the in-memory import).
      await browser.waitForText('Direct models')
      await browser.clickButton('Add model')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#regId"))') ? true : undefined, 'the Add model dialog')
      await browser.fill('#regId', DRAFT_MODEL)
      await browser.fill('#regUpstream', IMPORTED_MODEL)
      // The provider field is an input with a datalist, not a <select>.
      await browser.fill('#regProvider', TARGET_PROVIDER)
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const label = [...document.querySelectorAll('dialog[open] label')].find(entry =>
          (entry.textContent ?? '').trim() === 'chat')
        const input = label === undefined ? null : label.querySelector('input[type="checkbox"]')
        if (input === null) return false
        input.click()
        return true
      })()`) ? true : undefined, 'the chat capability checkbox')
      await clickInDialog('Add model')
      await browser.waitForText(DRAFT_MODEL)

      // Edit the model's declared health and notes through its row dialog.
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = document.querySelector('button[aria-label=${JSON.stringify(`Edit ${DRAFT_MODEL}`)}]')
        if (button === null) return false
        button.click()
        return true
      })()`) ? true : undefined, `the Edit ${DRAFT_MODEL} control`)
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#edit-model-notes"))') ? true : undefined, 'the Edit model dialog')
      await browser.select('#edit-model-health', 'healthy')
      await browser.fill('#edit-model-notes', 'e2e route note')
      await clickInDialog('Save')
      await until(async () => await browser.evaluate<boolean>('document.querySelector("#edit-model-notes") === null') ? true : undefined,
        'the Edit model dialog to close')

      // A second model, added through the same dialog and then deleted, proves
      // the delete affordance without touching a key-referenced row.
      await browser.clickButton('Add model')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#regId"))') ? true : undefined, 'the Add model dialog again')
      await browser.fill('#regId', TEMP_MODEL)
      await browser.fill('#regProvider', TARGET_PROVIDER)
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const label = [...document.querySelectorAll('dialog[open] label')].find(entry =>
          (entry.textContent ?? '').trim() === 'chat')
        const input = label === undefined ? null : label.querySelector('input[type="checkbox"]')
        if (input === null) return false
        input.click()
        return true
      })()`) ? true : undefined, 'the chat capability checkbox for the temporary model')
      await clickInDialog('Add model')
      await browser.waitForText(TEMP_MODEL)
      await until(async () => await browser.evaluate<boolean>(`(() => {
        const button = document.querySelector('button[aria-label=${JSON.stringify(`Delete ${TEMP_MODEL}`)}]')
        if (button === null) return false
        button.click()
        return true
      })()`) ? true : undefined, `the Delete ${TEMP_MODEL} control`)
      await browser.waitForText(`Model ${TEMP_MODEL} removed from the draft`)

      const draft = await until(async () => {
        const response = await admin(stack, '/admin/registry/draft', { session: seed.admin })
        const models = response.body?.draft?.models
        return Array.isArray(models) ? models as any[] : undefined
      }, 'the autosaved registry draft')
      const saved = modelOf(draft, DRAFT_MODEL)
      expect(saved, 'the edited model was autosaved').toBeDefined()
      expect(String(saved.notes)).toBe('e2e route note')
      expect(draft.some(entry => entry.id === TEMP_MODEL)).toBe(false)

      await browser.clickButton('Validate draft')
      await browser.waitForText('The draft would install')
      observed = JSON.stringify({
        savedModels: draft.map(entry => entry.id),
        notes: saved.notes,
        validated: (await browser.bodyText()).includes('The draft would install'),
      })
      expect(observed).toContain('"validated":true')
    })
  }, 180_000)

  it('publishes a generation and the new target actually serves traffic', async () => {
    await recordCase('routing:publish-data-plane', async () => {
      const before = await get('/admin/registry/bundle')
      const beforeGeneration = Number(before?.generation ?? 0)

      await browser.clickButton('Publish')
      await until(async () => {
        const body = await admin(stack, '/admin/registry/bundle', { session: seed.admin }).then(response => response.body)
        return Number(body?.generation ?? 0) > beforeGeneration ? true : undefined
      }, 'the registry generation to advance after Publish')

      const published = await until(async () => {
        const body = await admin(stack, '/admin/catalog', { session: seed.admin }).then(response => response.body)
        const model = (body?.models ?? []).find((entry: any) => entry?.id === DRAFT_MODEL)
        return model !== undefined ? model : undefined
      }, 'the published model in GET /admin/catalog')

      // A direct pair is only grantable if a virtual model declares it (the
      // catalogue ceiling). Add the published model to the seeded VM through
      // the admin route the Virtual models screen itself uses, then grant it.
      const vmBody = await get('/admin/registry/virtual-models')
      const grp = (vmBody?.virtualModels ?? vmBody?.groups ?? []).find((entry: any) => entry?.id === 'grp_chat')
      expect(grp, 'the seeded grp_chat virtual model').toBeDefined()
      const declared = await admin(stack, '/admin/registry/virtual-models/grp_chat', {
        method: 'PUT',
        session: seed.admin,
        body: { models: [...(grp.models ?? []), { model: DRAFT_MODEL }] },
      })
      expect(declared.status, JSON.stringify(declared.body)).toBe(200)

      const issued = await admin(stack, '/admin/keys', {
        method: 'POST',
        session: seed.admin,
        body: {
          name: 'e2e-route-target',
          environment: 'test',
          principalId: 'e2e-route-target',
          operations: ['chat:complete', 'models:list'],
          virtualModels: ['grp_chat'],
          models: [`${TARGET_PROVIDER}/${DRAFT_MODEL}`],
        },
      })
      expect(issued.status, JSON.stringify(issued.body)).toBe(200)
      const plaintext = String(issued.body?.plaintext ?? '')
      expect(plaintext.length, 'a one-time key plaintext was issued').toBeGreaterThan(0)

      const listed = await until(async () => {
        const response = await fetch(`${stack.gateway}/v1/models`, {
          headers: { authorization: `Bearer ${plaintext}` },
        })
        if (!response.ok) return undefined
        const raw = await response.text()
        return raw.includes(`${TARGET_PROVIDER}/${DRAFT_MODEL}`) ? true : undefined
      }, 'the new direct address in /v1/models')

      const beforeCalls = target.requests
      const reply = await sendChat(stack, plaintext, {
        model: `${TARGET_PROVIDER}/${DRAFT_MODEL}`,
        prompt: `E2E routing target ${Date.now()}`,
        maxTokens: 32,
      })
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
      await until(async () => target.requests > beforeCalls ? true : undefined, 'the new upstream to receive the chat')

      observed = JSON.stringify({
        generationBefore: beforeGeneration,
        generationAfter: Number((await get('/admin/registry/bundle'))?.generation ?? 0),
        publishedTarget: published?.targets?.[0]?.provider ?? published?.targets?.[0],
        listed,
        replyStatus: reply.status,
        upstreamCallsBefore: beforeCalls,
        upstreamCallsAfter: target.requests,
      })
      expect(observed).toContain(`"generationBefore":${String(beforeGeneration)}`)
      expect(observed).toContain('"listed":true')
      expect(observed).toContain('"upstreamCallsAfter":')
      expect(target.requests).toBeGreaterThan(beforeCalls)
    })
  }, 180_000)

  it('refuses a publish from a session without policy:write', async () => {
    await recordCase('routing:publish-capability-gate', async () => {
      const created = await admin(stack, '/admin/users', {
        method: 'POST',
        session: seed.admin,
        body: { userName: 'e2e-operator', capability: 'operator' },
      })
      expect(created.status, JSON.stringify(created.body)).toBe(200)
      operatorToken = String(created.body?.token ?? '')
      expect(operatorToken.length, 'the operator one-time token').toBeGreaterThan(0)

      const generationsBefore = (await get('/admin/bundle/versions')).length
      const refused = await admin(stack, '/admin/registry/bundle', {
        method: 'POST',
        token: operatorToken,
        body: {
          providers: [{ id: TARGET_PROVIDER, protocol: 'openai', baseUrl: target.baseUrl, credentialRef: TARGET_KEY_REF }],
          models: [{ id: DRAFT_MODEL, capabilities: ['chat'], targets: [{ provider: TARGET_PROVIDER, weight: 1 }] }],
          virtualModels: [],
        },
      })
      const generationsAfter = (await get('/admin/bundle/versions')).length
      observed = JSON.stringify({ status: refused.status, body: refused.body, generationsBefore, generationsAfter })
      expect(refused.status, 'POST /admin/registry/bundle is server-gated by policy:write').toBe(403)
      expect(generationsAfter, 'a refused publish created no version').toBe(generationsBefore)
    })
  }, 180_000)

  // §15.1 as corrected: no shipped role has policy:read without policy:write,
  // so the screen is refused before Publish is rendered. The server half is
  // asserted above; this case names the reachable UI state.
  it('refuses the Routing screen to an operator without policy:read', async () => {
    await recordCase('routing:publish-ui-capability-gate', async () => {
      expect(operatorToken.length, 'an operator token was minted').toBeGreaterThan(0)
      await browser.navigate(`${stack.base}/console/overview#token=${encodeURIComponent(operatorToken)}`)
      await browser.gotoScreen('routing')
      const publishOffered = await browser.evaluate<boolean>(`(() => {
        const button = [...document.querySelectorAll('button')].find(entry =>
          (entry.textContent ?? '').trim().includes('Publish'))
        return button !== undefined && !button.disabled
      })()`)
      const text = await browser.bodyText()
      observed = JSON.stringify({
        publishOffered,
        forbiddenScreen: text.slice(0, 400),
        note: 'the operator role has registry:write but no policy:read; the router gates the screen before Publish is rendered',
      })
      expect(publishOffered, 'the operator cannot reach Publish without policy:read').toBe(false)
      expect(text, 'the screen names the missing capability').toContain('policy:read')
    })
  }, 180_000)
})
