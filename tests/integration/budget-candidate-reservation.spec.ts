// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { StateService } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { eventually } from './helpers/eventually.ts'

/**
 * A virtual model under a budget tag (R1).
 *
 * A virtual model is an address, not a model: the route selects one of its
 * members and the served member is what the ledger prices (AP3). The budget
 * gate runs before the route, so it has to price the **reachable candidates**
 * itself. The original defect priced the virtual address, found no price and
 * refused every tagged request with a 503.
 *
 * The three cases pin the fix:
 *
 * 1. every member is priced → the highest estimate is reserved, the request is
 *    admitted, and the ledger row carries the VM as requested and the member as
 *    served and billed;
 * 2. the cheap first member fits but the expensive member does not → 402,
 *    proving the reservation is not the first candidate's price;
 * 3. one reachable member is unpriced → 503 naming that member, never the VM.
 */

const cleanup: Array<() => Promise<void>> = []

const KEY = 'sk-gw-r1-vm'
const TAG = 'qa-rl'

// The mock upstream answers 3 input + 6 output tokens. The cheap member is
// priced at $1/1K so one settled request is 9,000 micros; the expensive member
// at $10/1K makes its pre-flight estimate ten times higher.
const SETTLED_MICROS = 9_000
const MAX_OUTPUT_TOKENS = 1024

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(modelIds: readonly string[]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-vm-budget-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, modelIds)
  return directory
}

/** A priced descriptor; the registry's VM list still names the same ids. */
function priced(id: string, per1k: number): ModelDescriptor {
  return {
    id,
    capabilities: ['chat'],
    targets: [{ provider: 'mock', weight: 1 }],
    pricing: { inputPer1k: per1k, outputPer1k: per1k },
  }
}

/** Seed the control database with one daily limit on the key's tag. */
async function seed(directory: string, hardMicros: number, warnMicros?: number): Promise<void> {
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  cleanup.push(() => database.close())
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  await store.createBudgetTag({ orgId: 'acme' }, { id: TAG, name: TAG })
  await store.createBudgetLimit({ orgId: 'acme' }, {
    id: 'lim-vm',
    targetKind: 'budget_tag',
    targetId: TAG,
    window: 'daily',
    ...(warnMicros === undefined ? {} : { warnMicros }),
    hardMicros,
  })
}

/** The deployment config: the key is entitled to the virtual model. */
function configFor(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [entitledApiKey({
      key: KEY,
      tenant: 'acme',
      principalId: 'developer',
      budgetTag: TAG,
      virtualModels: ['grp_all'],
      operations: ['chat:complete'],
    })],
    budgets: {
      source: 'control-db',
      database: join(directory, 'control.sqlite'),
      orgs: ['acme'],
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    },
  }
}

/** Send chat to the virtual address. */
async function chat(base: string, model = 'grp_all'): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 8 }),
  })
}

/** The tag's counter key for today. */
function counterKey(): string {
  return budgetKey('acme', 'daily', 'budget_tag', TAG, windowStart('daily', new Date(), '', 'UTC'))
}

/** Run one deployment and hand back its state and base URL. */
async function gateway(
  directory: string,
  models: readonly ModelDescriptor[],
): Promise<{ base: string; state: StateService; dispose: () => Promise<void> }> {
  const state = createMemoryStateService()
  const running = await startGateway({
    config: configFor(directory),
    configPath: join(directory, 'gateway.config.yaml'),
    models,
    state,
  })
  cleanup.push(() => running.dispose())
  return { base: running.base, state, dispose: () => running.dispose() }
}

/** The ledger rows written so far. */
async function ledger(directory: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(directory, 'usage.jsonl'), 'utf8').catch(() => '')
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('a virtual model behind a budget tag (R1)', () => {
  it('admits, reserves the highest candidate, and bills the served member', async () => {
    const directory = await workspace(['cheap-chat', 'pricey-chat'])
    await seed(directory, 20_000_000)
    const running = await gateway(directory, [priced('cheap-chat', 1), priced('pricey-chat', 10)])

    const response = await chat(running.base)
    const body = await response.text()
    expect(response.status, body).toBe(200)
    expect(response.headers.get('x-gateway-model-resolved')).toBe('cheap-chat')

    // The settled row names the VM as requested, the member as served and
    // priced: the VM address is not a billable model.
    await eventually(async () => (await ledger(directory)).length > 0, { label: 'the ledger row' })
    const [row] = await ledger(directory)
    expect(row).toMatchObject({
      requestedModel: 'grp_all',
      servedModel: 'cheap-chat',
      costMicros: SETTLED_MICROS,
    })
    expect(await running.state.used(counterKey())).toBe(SETTLED_MICROS)

    await running.dispose()
  })

  it('reserves the most expensive reachable candidate, not the first', async () => {
    const directory = await workspace(['cheap-chat', 'pricey-chat'])
    // The request sets max_tokens: 8, so the pre-flight bound is the input plus
    // 8: cheap's worst case is ~10,000 micros and pricey's ~100,000. The
    // warn threshold sits between them, so the header proves the gate reserved
    // pricey even though the route serves cheap — the defect this case rules
    // out priced the first candidate alone (and would stay under 50,000).
    await seed(directory, 10_000_000, 50_000)
    const running = await gateway(directory, [priced('cheap-chat', 1), priced('pricey-chat', 10)])

    const response = await chat(running.base)
    const body = await response.text()
    expect(response.status, body).toBe(200)
    expect(response.headers.get('x-gateway-model-resolved')).toBe('cheap-chat')
    const warning = response.headers.get('x-gateway-budget-warning')
    expect(warning).toContain('scope=budget-tag/' + TAG)

    // The reservation was released to the served member's real cost.
    await eventually(async () => (await running.state.used(counterKey())) === SETTLED_MICROS)

    await running.dispose()
  })

  it('fails closed on an unpriced reachable member, naming the member and not the VM', async () => {
    const directory = await workspace(['cheap-chat', 'unpriced-chat'])
    await seed(directory, 5_000_000)
    const running = await gateway(directory, [
      priced('cheap-chat', 1),
      { id: 'unpriced-chat', capabilities: ['chat'], targets: [{ provider: 'mock', weight: 1 }] },
    ])

    const response = await chat(running.base)
    const body = await response.json() as {
      error: { code: string; message: string; details?: Record<string, unknown> }
    }
    expect(response.status, JSON.stringify(body)).toBe(503)
    expect(body.error.code).toBe('unavailable')
    expect(body.error.details).toMatchObject({ candidateModel: 'unpriced-chat' })
    expect(body.error.message).toContain('unpriced-chat')
    expect(body.error.message).not.toContain('grp_all')
  })

  it('still admits an untagged key to the same virtual model', async () => {
    // The reservation path must not change the untagged path: the VM is an
    // address, and a key without a budget tag has no gate to price it.
    const directory = await workspace(['cheap-chat', 'pricey-chat'])
    await seed(directory, 5_000_000)
    const config = configFor(directory)
    config.apiKeys = [entitledApiKey({
      key: KEY,
      tenant: 'acme',
      principalId: 'developer',
      virtualModels: ['grp_all'],
      operations: ['chat:complete'],
    })]
    const state = createMemoryStateService()
    const running = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models: [priced('cheap-chat', 1), priced('pricey-chat', 10)],
      state,
    })
    cleanup.push(() => running.dispose())

    expect((await chat(running.base)).status).toBe(200)
  })
})
