// SPDX-License-Identifier: Apache-2.0
/**
 * The composition root's two injected seams that the HTTP stack never calls
 * without help.
 *
 * - The **Anthropic passthrough** takes an optional `context`: the Messages
 *   route always hands it the resolved route, but the function is also the seam
 *   an embedding caller uses with a body of its own, where the model is still an
 *   address. That fallback resolves the address against the registry, and the
 *   tenant it resolves for is the caller's, or `default` when there is none.
 * - The **budget pre-flight estimate** reserves against every candidate the
 *   route can reach. A provider pin prices its one pair; a virtual-model ring
 *   is priced at its most expensive reachable candidate, and an address the
 *   grammar rejects has no model to price, so it yields no estimate rather than
 *   a guess. The reservation is stated in the reporting currency, so a
 *   missing exchange rate is a named refusal rather than an invented 1:1.
 *
 * Both are captured from the options the root actually builds, so the test
 * exercises the deployed closure rather than a copy of it.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { startGateway } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace with a priced registry and a budget limit. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-seams-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeFile(join(directory, 'registry.yaml'), [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    '  - id: mock-chat',
    '    capabilities: [chat]',
    '    pricing:',
    '      inputPer1k: 1',
    '      outputPer1k: 1',
    '    targets:',
    '      - provider: mock',
    '',
  ].join('\n'))
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  try {
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await store.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'batch' })
    await store.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      window: 'daily',
      warnMicros: 400,
      hardMicros: 1_000_000,
    })
  } finally {
    await database.close()
  }
  return directory
}

/** A budget-enabled config over the workspace. */
function configFor(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [{
      key: 'sk-gw-seams',
      tenant: 'acme',
      principalId: 'developer',
      models: ['mock/mock-chat'],
      operations: ['chat:complete', 'models:list'],
      budgetTags: ['batch'],
    }],
    budgets: {
      source: 'control-db',
      database: join(directory, 'control.sqlite'),
      maxOutputTokens: 1024,
    },
  }
}

/**
 * Start the root with spies on the two seams it injects.
 *
 * The estimate is the closure the budget plugin actually received, so a case
 * exercises the deployed composition rather than a copy of it.
 * @param directory - the temporary workspace.
 * @param pricing - the deployment's pricing section, when a case overrides it.
 * @returns the server options and the budget estimator seam.
 */
async function seamsFor(directory: string, pricing?: CliConfig['pricing']) {
  const http = await import('@aifudogs/gateway-http')
  const plugins = await import('@aifudogs/gateway-first-party-plugins')
  const server = vi.spyOn(http, 'defineGatewayServer')
  const firstParty = vi.spyOn(plugins, 'firstPartyPlugins')
  const config = pricing === undefined ? configFor(directory) : { ...configFor(directory), pricing }
  const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
  cleanup.push(() => gateway.dispose())
  const budget = firstParty.mock.calls.at(-1)?.[0].budget
  return {
    options: server.mock.calls.at(-1)?.[0],
    estimate: budget === false || budget === undefined ? undefined : budget.estimate,
  }
}

/** One admitted scope and one priced request, as the HTTP stack would build them. */
const scope = { tenant: 'acme' } as never
const pricedRequest = {
  model: 'mock/mock-chat',
  action: 'chat:complete',
  messages: [{ role: 'user', content: 'hello' }],
  metadata: new Map(),
} as never

describe('the composition root seams the HTTP stack supplies at run time', () => {
  it('resolves the passthrough address itself and defaults the tenant', async () => {
    const directory = await workspace()
    const { options, estimate } = await seamsFor(directory)
    const passthrough = options?.anthropic
    expect(passthrough).toBeDefined()
    const body = JSON.stringify({ model: 'mock/mock-chat', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })

    // No context at all: the tenant defaults, and the mock provider has no
    // endpoint, so the address resolves and then refuses visibly.
    await expect(passthrough!(body, {}, undefined)).rejects.toThrow(/no Anthropic-compatible endpoint/)

    // A context with no route is the same fallback, but the caller's tenant
    // is the one the registry resolves for.
    await expect(passthrough!(body, {}, { scope, route: undefined as never }))
      .rejects.toThrow(/no Anthropic-compatible endpoint/)

    // The estimate is the closure the budget plugin received.
    expect(estimate).toBeDefined()

    // Both address forms estimate: a provider pin prices its one pair, and a
    // virtual-model ring is priced across every reachable candidate. A bare
    // model id that names no virtual model, or a token the grammar rejects,
    // is no address at all, so it yields no estimate and leaves the refusal
    // to the route phase.
    const priced = await estimate!(scope, pricedRequest)
    expect(priced).toBeDefined()
    expect(priced!.tokens).toBeGreaterThanOrEqual(1024)
    expect(await estimate!(scope, {
      model: 'mock-chat',
      action: 'chat:complete',
      messages: [{ role: 'user', content: 'hello' }],
      metadata: new Map(),
    } as never)).toBeUndefined()
    expect(await estimate!(scope, {
      model: 'not an address',
      action: 'chat:complete',
      messages: [{ role: 'user', content: 'hello' }],
      metadata: new Map(),
    } as never)).toBeUndefined()
  }, 20_000)

  it('prices a candidate in the reporting currency and carries the FX snapshot', async () => {
    const usd = await seamsFor(await workspace())
    const base = await usd.estimate!(scope, pricedRequest)
    expect(base).toBeDefined()
    expect(base!.currency).toBe('USD')
    // A same-currency estimate needs no rate, so it carries none.
    expect(base!.fx).toBeUndefined()

    // `pricing.exchange` is reporting units per base unit, so the USD contract
    // is scaled once into CNY rather than inverted.
    const cny = await seamsFor(await workspace(), {
      currency: 'CNY',
      baseCurrency: 'USD',
      exchange: { CNY: 7 },
    })
    const converted = await cny.estimate!(scope, pricedRequest)
    expect(converted).toBeDefined()
    expect(converted!.currency).toBe('CNY')
    expect(converted!.fx).toEqual(expect.objectContaining({ rates: { CNY: 7 } }))
    expect(converted!.micros).toBe(Math.round(base!.micros * 7))
  }, 30_000)

  it('refuses a reporting currency it cannot convert from the price currency', async () => {
    const directory = await workspace()
    const { estimate } = await seamsFor(directory, { currency: 'CNY', baseCurrency: 'USD' })
    // The registry states its rates in USD — the base currency — so a CNY
    // report with no `pricing.exchange` entry has no honest number to reserve.
    // Name the missing pair instead of comparing at an invented 1:1 rate.
    await expect(estimate!(scope, pricedRequest)).rejects.toMatchObject({
      code: 'unavailable',
      status: 503,
      message: 'no FX rate is available to price a USD model in CNY',
      details: { reason: 'fx-unavailable', from: 'USD', to: 'CNY' },
    })
  }, 20_000)
})
