// SPDX-License-Identifier: Apache-2.0
/**
 * Console E2E — Serve / virtual models (plan §11, §13).
 *
 * Creates a virtual model through the real UI, edits its membership, routing
 * strategy and attempt cap, proves the referencing key's entitlement changes,
 * then uses the row stop to turn the address off and back on. A second,
 * unreferenced virtual model is deleted; the referenced one must stay.
 */

import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromePath, until } from '../../helpers/cdp.ts'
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

const enabled = process.env['AIFUDOGS_CONSOLE_E2E'] === '1' && chromePath() !== undefined
const VM = 'e2e_v_route'
const TEMP_VM = 'e2e_v_temp'
const EXTRA_MODEL = 'e2e-extra'

let config!: E2EConfig
let stack!: Stack
let browser!: BrowserDriver
let seed!: SeedResult
let directModel = ''
let secondModel = EXTRA_MODEL
let vmKey = ''
let observed = ''

function safe(read: () => string): string {
  try {
    return read()
  } catch (error) {
    return `observation failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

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

function models(body: any): any[] {
  const list = body?.virtualModels ?? body?.groups
  return Array.isArray(list) ? list : []
}

async function vmList(): Promise<any[]> {
  return models(await get('/admin/registry/virtual-models'))
}

function vmOf(list: readonly any[], id: string): any {
  return list.find(entry => entry?.id === id)
}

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

/** Pick a catalog model by typing its name into a ModelPicker and taking the option. */
async function pickModel(searchLabel: string, modelId: string): Promise<void> {
  await browser.fill(`input[aria-label=${JSON.stringify(searchLabel)}]`, modelId)
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const option = [...document.querySelectorAll('dialog[open] [role="option"]')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(modelId)})
    if (option === undefined) return false
    option.click()
    return true
  })()`) ? true : undefined, `the model option ${modelId}`)
}

/** Open the editor drawer for one virtual-model row. */
async function openVm(id: string): Promise<void> {
  await until(async () => await browser.evaluate<boolean>(`(() => {
    const button = [...document.querySelectorAll('button.rowbtn')].find(entry =>
      (entry.textContent ?? '').trim() === ${JSON.stringify(id)})
    if (button === undefined) return false
    button.click()
    return true
  })()`) ? true : undefined, `the ${id} row`)
  await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#virtualModelMaxAttempts"))') ? true : undefined,
    `the editor for ${id}`)
}

describe.skipIf(!enabled)('console E2E — virtual models', () => {
  beforeAll(async () => {
    config = JSON.parse(readFileSync(process.env['AIFUDOGS_E2E_CONFIG']!, 'utf8')) as E2EConfig
    const configured = config.upstream.model
    const primary = configured.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'chat'
    const pricing = { inputPer1k: 0.001, outputPer1k: 0.002 }
    stack = await startStack(config, {
      registry: {
        models: [
          {
            id: primary,
            canonicalId: `local/${configured}`,
            capabilities: ['chat'],
            targets: [{ provider: 'e2e', model: configured, weight: 1 }],
            pricing,
          },
          {
            id: EXTRA_MODEL,
            canonicalId: 'local/e2e-extra',
            capabilities: ['chat'],
            targets: [{ provider: 'e2e', model: configured, weight: 1 }],
            pricing,
          },
        ],
      },
    })
    browser = await launchBrowser(config, stack.base)
    seed = await seedBaseline(stack, config)
    directModel = `e2e/${primary}`
    secondModel = EXTRA_MODEL
    await browser.signIn(stack.adminToken)
  }, 180_000)

  afterAll(async () => {
    try {
      await browser?.close()
    } finally {
      await stack?.dispose()
    }
  }, 60_000)

  it('creates a virtual model with a strategy, attempt cap and one member', async () => {
    await recordCase('virtual-models:create', async () => {
      const catalog = await get('/admin/catalog')
      const first = Array.isArray(catalog?.models) ? catalog.models[0]?.id : undefined
      expect(typeof first, 'the catalog names a model').toBe('string')

      await browser.gotoScreen('virtual-models')
      await browser.clickButton('Create virtual model')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#newVirtualModelId"))') ? true : undefined,
        'the Create virtual model dialog')
      await browser.fill('#newVirtualModelId', VM)
      await pickModel('Search models for the new virtual model', String(first))
      await clickInDialog('Add model entry')
      await browser.select('#newVirtualModelStrategy', 'round_robin')
      await browser.fill('#newVirtualModelMaxAttempts', '2')
      await clickInDialog('Create')
      await browser.waitForText(`Virtual model ${VM} published as generation`)

      const created = await until(async () => {
        const row = vmOf(await vmList(), VM)
        return row !== undefined ? row : undefined
      }, `the published ${VM}`)
      observed = JSON.stringify(created)
      expect(created.disabled, 'a new virtual model is enabled').toBe(false)
      expect(created.maxAttempts).toBe(2)
      expect(created.upstreamRouting?.strategy ?? 'disabled').toBe('round_robin')
      expect(created.models.map((entry: any) => entry.model)).toContain(String(first))
    })
  }, 180_000)

  it('grants a key the virtual model and serves traffic through it', async () => {
    await recordCase('virtual-models:entitlement', async () => {
      const issued = await admin(stack, '/admin/keys', {
        method: 'POST',
        session: seed.admin,
        body: {
          name: 'e2e-vm-key',
          environment: 'test',
          principalId: 'e2e-vm-key',
          operations: ['chat:complete', 'models:list'],
          virtualModels: [VM],
        },
      })
      expect(issued.status, JSON.stringify(issued.body)).toBe(200)
      vmKey = String(issued.body?.plaintext ?? '')
      expect(vmKey.length, 'a one-time key plaintext').toBeGreaterThan(0)

      const listed = await until(async () => {
        const response = await fetch(`${stack.gateway}/v1/models`, { headers: { authorization: `Bearer ${vmKey}` } })
        if (!response.ok) return undefined
        const body = await response.json() as { data?: readonly { id?: string }[] }
        return (body.data ?? []).some(entry => entry.id === VM) ? true : undefined
      }, `${VM} in the key's /v1/models`)

      const reply = await sendChat(stack, vmKey, {
        model: VM,
        prompt: `E2E virtual model ${Date.now()}`,
        maxTokens: 32,
      })
      const keyRow = (await get('/admin/keys') as any[]).find(entry => entry?.name === 'e2e-vm-key')
      observed = JSON.stringify({ listed, status: reply.status, keyVirtualModels: keyRow?.virtualModels })
      expect(listed).toBe(true)
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
      expect(keyRow?.virtualModels, 'the key record names the virtual model').toContain(VM)
    })
  }, 180_000)

  it('edits membership, strategy and attempts, then disables and re-enables', async () => {
    await recordCase('virtual-models:edit-stop-recovery', async () => {
      await browser.gotoScreen('virtual-models')
      await openVm(VM)
      await pickModel('Search models to add', secondModel)
      await clickInDialog('Add model entry')
      await browser.select('#virtualModelStrategy', 'disabled')
      await browser.fill('#virtualModelMaxAttempts', '4')
      await clickInDialog('Save')
      await clickInDialog('Close')
      await until(async () => {
        const row = vmOf(await vmList(), VM)
        return row?.maxAttempts === 4 ? row : undefined
      }, 'the saved attempt cap')

      const edited = vmOf(await vmList(), VM)
      expect(edited.models.map((entry: any) => entry.model)).toContain(secondModel)
      expect(edited.upstreamRouting?.strategy ?? 'disabled').toBe('disabled')
      // The referencing key's record is untouched by a membership edit.
      const keyRow = (await get('/admin/keys') as any[]).find(entry => entry?.name === 'e2e-vm-key')
      expect(keyRow?.virtualModels).toContain(VM)

      await until(async () => await browser.evaluate<boolean>(`(() => {
        const row = [...document.querySelectorAll('tr')].find(entry => (entry.textContent ?? '').includes(${JSON.stringify(VM)}))
        const button = row === undefined ? undefined : [...row.querySelectorAll('button')].find(entry => entry.getAttribute('aria-label') === ${JSON.stringify('Disable ' + VM)})
        if (button === undefined) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the row Disable control')
      await until(async () => vmOf(await vmList(), VM)?.disabled === true ? true : undefined, 'the disabled virtual model')

      const refused = await sendChat(stack, vmKey, {
        model: VM,
        prompt: `E2E VM stopped ${Date.now()}`,
        maxTokens: 32,
      })
      const refusalCode = refused.body?.error?.details?.code ?? refused.body?.error?.code
      expect(refused.status, JSON.stringify(refused.body)).toBe(403)
      expect(refusalCode, 'the named refusal').toBe('virtual_model_disabled')

      await until(async () => await browser.evaluate<boolean>(`(() => {
        const row = [...document.querySelectorAll('tr')].find(entry => (entry.textContent ?? '').includes(${JSON.stringify(VM)}))
        const button = row === undefined ? undefined : [...row.querySelectorAll('button')].find(entry => entry.getAttribute('aria-label') === ${JSON.stringify('Enable ' + VM)})
        if (button === undefined) return false
        button.click()
        return true
      })()`) ? true : undefined, 'the row Enable control')
      await until(async () => vmOf(await vmList(), VM)?.disabled === false ? true : undefined, 'the re-enabled virtual model')
      const recovered = await sendChat(stack, vmKey, {
        model: VM,
        prompt: `E2E VM recovered ${Date.now()}`,
        maxTokens: 32,
      })
      observed = JSON.stringify({
        edited: { models: edited.models.map((entry: any) => entry.model), strategy: edited.upstreamRouting, attempts: edited.maxAttempts },
        refusal: { status: refused.status, code: refusalCode },
        recovered: recovered.status,
        keyVirtualModels: keyRow?.virtualModels,
      })
      expect(recovered.status, JSON.stringify(recovered.body)).toBe(200)
    })
  }, 180_000)

  it('deletes an unreferenced virtual model and keeps the referenced one', async () => {
    await recordCase('virtual-models:delete-unreferenced', async () => {
      const catalog = await get('/admin/catalog')
      const first = Array.isArray(catalog?.models) ? catalog.models[0]?.id : undefined
      await browser.gotoScreen('virtual-models')
      await browser.clickButton('Create virtual model')
      await until(async () => await browser.evaluate<boolean>('Boolean(document.querySelector("#newVirtualModelId"))') ? true : undefined,
        'the Create virtual model dialog')
      await browser.fill('#newVirtualModelId', TEMP_VM)
      await pickModel('Search models for the new virtual model', String(first))
      await clickInDialog('Add model entry')
      await clickInDialog('Create')
      await browser.waitForText(`Virtual model ${TEMP_VM} published as generation`)
      await until(async () => vmOf(await vmList(), TEMP_VM) !== undefined ? true : undefined, `the temporary ${TEMP_VM}`)

      await openVm(TEMP_VM)
      const deleteOffered = await browser.evaluate<boolean>(`(() => {
        const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
        if (dialog === undefined) return false
        return [...dialog.querySelectorAll('button')].some(entry => (entry.textContent ?? '').trim() === 'Delete')
      })()`)
      expect(deleteOffered, 'an unreferenced virtual model offers Delete').toBe(true)
      await clickInDialog('Delete')
      await until(async () => vmOf(await vmList(), TEMP_VM) === undefined ? true : undefined, `${TEMP_VM} to be deleted`)

      await openVm(VM)
      const referencedDelete = await browser.evaluate<boolean>(`(() => {
        const dialog = [...document.querySelectorAll('dialog[open]')].at(-1)
        if (dialog === undefined) return false
        return [...dialog.querySelectorAll('button')].some(entry => (entry.textContent ?? '').trim() === 'Delete')
      })()`)
      observed = JSON.stringify({ deleteOffered, referencedDelete, remaining: (await vmList()).map(entry => entry.id) })
      expect(referencedDelete, 'a key-referencing virtual model must not offer Delete').toBe(false)
      expect((await vmList()).map(entry => entry.id)).toContain(VM)
    })
  }, 180_000)

  it('direct-model traffic still works after the virtual-model edits', async () => {
    await recordCase('virtual-models:direct-traffic-control', async () => {
      const reply = await sendChat(stack, seed.keys['key-narrow'] ?? Object.values(seed.keys)[0]!, {
        model: directModel,
        prompt: `E2E direct control ${Date.now()}`,
        maxTokens: 32,
      })
      observed = JSON.stringify({ model: directModel, status: reply.status, body: reply.body })
      expect(reply.status, JSON.stringify(reply.body)).toBe(200)
    })
  }, 120_000)
})
