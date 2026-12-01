// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import type { BudgetTargetKind } from '@aifudogs/gateway-budget'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { StateService } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import type { ControlPlaneConfig } from '../../packages/cli/src/control.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { eventually, eventuallyValue } from './helpers/eventually.ts'

/**
 * Budgets, end to end.
 *
 * A limit committed in the control plane reaches a running data plane on an
 * event (here `SIGHUP`), the 5-hour/daily window is computed identically on
 * every node, a hard limit refuses with 402 and charges nothing, a warning
 * admits and travels in a header, and the reservation is reconciled to the
 * provider-priced cost.
 */

const cleanup: Array<() => Promise<void>> = []

// The pre-flight estimate prices the caller's tokens plus the request's own
// `max_tokens` at $1/1K, falling back to 1,024 when it names none. A hard
// limit below the estimate refuses before any request is sent upstream; one
// well above it admits.
const ADMIT_HARD = 10_000_000
const REFUSE_HARD = 500_000
// The mock settles at 3 input + 6 output tokens = 9,000 micros per request.
const SETTLED_MICROS = 9_000

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-budget-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** One spend limit to create in the control database. */
interface LimitSpec {
  readonly id: string
  readonly targetKind: BudgetTargetKind
  readonly targetId: string
  readonly hardMicros: number
  readonly warnMicros?: number
}

/**
 * Seed a control database with spend limits.
 *
 * `before` creates any target the store validates against (a virtual key, an
 * org unit) before the limit that binds it. Budget tags are flat and registered
 * here as they are created.
 */
async function seedLimits(
  directory: string,
  specs: readonly LimitSpec[],
  before?: (store: ControlPlaneStore) => Promise<void>,
): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  cleanup.push(() => database.close())
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  if (before !== undefined) await before(store)
  for (const spec of specs) {
    if (spec.targetKind === 'budget_tag') {
      await store.createBudgetTag({ orgId: 'acme' }, { id: spec.targetId, name: spec.targetId })
    }
    await store.createBudgetLimit({ orgId: 'acme' }, {
      id: spec.id,
      targetKind: spec.targetKind,
      targetId: spec.targetId,
      window: 'daily',
      ...(spec.warnMicros === undefined ? {} : { warnMicros: spec.warnMicros }),
      hardMicros: spec.hardMicros,
    })
  }
  return store
}

/** Seed a control database with one budget tag limit (the original fixture). */
async function seed(directory: string, hardMicros: number): Promise<ControlPlaneStore> {
  return seedLimits(directory, [{
    id: 'lim-batch',
    targetKind: 'budget_tag',
    targetId: 'batch',
    warnMicros: 400,
    hardMicros,
  }])
}

/** The priced descriptor the gateway serves (D69: a registry fact). */
const models: ModelDescriptor[] = [{
  id: 'mock-chat',
  capabilities: ['chat'],
  targets: [{ provider: 'mock', weight: 1 }],
  // 3 input + 6 output tokens at $1/1K = 9,000 micros per request.
  pricing: { inputPer1k: 1, outputPer1k: 1 },
}]

/** A config over the workspace. */
function configFor(directory: string, options: {
  /** Override the fixture key, e.g. one carrying several budget tags or a unit. */
  readonly key?: ReturnType<typeof entitledApiKey>
  /** Ship settled usage to an embedded control plane (O2). */
  readonly usageShip?: CliConfig['usageShip']
} = {}): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [options.key ?? entitledApiKey({
      key: 'sk-gw-budget-test',
      tenant: 'acme',
      principalId: 'developer',
      budgetTag: 'batch',
    })],
    ...(options.usageShip === undefined ? {} : { usageShip: options.usageShip }),
    budgets: {
      source: 'control-db',
      database: join(directory, 'control.sqlite'),
      orgs: ['acme'],
      maxOutputTokens: 1024,
    },
  }
}

/** One chat request. */
async function chat(base: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-budget-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
  })
}

/** One chat request with an explicit output ceiling. */
async function chatWith(base: string, maxTokens: number): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-budget-test' },
    body: JSON.stringify({
      model: 'mock/mock-chat',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: maxTokens,
    }),
  })
}

/** A target's counter key for today (defaults to the original `batch` tag). */
function counterKey(kind: BudgetTargetKind = 'budget_tag', id = 'batch'): string {
  return budgetKey('acme', 'daily', kind, id, windowStart('daily', new Date(), '', 'UTC'))
}

/** The warning header's entries, split on the comma HTTP uses to join them. */
function warningEntries(response: Response): string[] {
  const value = response.headers.get('x-gateway-budget-warning')
  if (value === null) return []
  return value.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
}

/** The control plane's durable budget-consumption view. */
async function consumption(controlBase: string, token: string): Promise<{
  source: string
  entries: Array<{ targetKind: string; targetId: string; spentMicros: number }>
}> {
  const response = await fetch(`${controlBase}/admin/api/admin/budgets/consumption`, {
    headers: { authorization: `Bearer ${token}` },
  })
  return await response.json() as {
    source: string
    entries: Array<{ targetKind: string; targetId: string; spentMicros: number }>
  }
}

describe('budget enforcement', () => {
  it('refuses a request over the hard limit with 402 and charges nothing', async () => {
    const directory = await workspace()
    await seed(directory, 500_000)
    const state = createMemoryStateService()
    // The window is already at its limit, so there is no headroom to clamp to
    // (a request below a limit that has room is admitted at the cap).
    await state.reserveMany([{ key: counterKey(), dimension: 'spend', amount: REFUSE_HARD }], REFUSE_HARD)
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'budget_tag', targetId: 'batch', window: 'daily' })
    // A refusal is not a consumption: the pre-existing spend is untouched.
    expect(await state.used(counterKey())).toBe(REFUSE_HARD)
  })

  it('reloads the node-local source on SIGHUP, admits, warns in a header, and settles the real cost', async () => {
    const directory = await workspace()
    const control = await seed(directory, 500_000)
    const state = createMemoryStateService()
    // Spend reaches the old ceiling before the reload, so the first request has
    // no headroom; the raised limit then leaves room for it.
    const seeded = await state.reserveMany([{ key: counterKey(), dimension: 'spend', amount: REFUSE_HARD }], REFUSE_HARD)
    await state.settle(seeded, REFUSE_HARD)
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(402)

    // Raise the ceiling in the control plane and ask the data plane to reload.
    const limits = await control.listBudgetLimits({ orgId: 'acme' })
    await control.updateBudgetLimit({ orgId: 'acme' }, limits[0]!.id, { hardMicros: 10_000_000 })
    process.emit('SIGHUP')

    const response = await eventuallyValue(
      () => chat(gateway.base),
      admitted => admitted.status === 200,
      { label: 'the gateway to admit the request' },
    )
    expect(response.status).toBe(200)
    // The reservation crossed the warning threshold; the header admits.
    expect(response.headers.get('x-gateway-budget-warning')).toContain('scope=budget-tag/batch')
    expect(response.headers.get('x-gateway-budget-warning')).toContain('remaining=')

    // The reservation is reconciled to the provider's usage (3 in, 6 out at
    // $1/1K = 9,000 micros), not left at the pre-flight estimate: the 500,000
    // of spend that was already settled plus 9,000.
    await eventually(async () => (await state.used(counterKey())) === 509_000)
  })

  it('fails startup when budgets are enabled but no model is priced', async () => {
    const directory = await workspace()
    await seed(directory, 10_000_000)
    const config = configFor(directory)
    const unpriced: ModelDescriptor[] = [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }]
    await expect(startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models: unpriced }))
      .rejects.toMatchObject({ diagnostic: { stage: 'budget' } })
  })

  it('fails startup when no valid snapshot exists anywhere', async () => {
    const directory = await workspace()
    const config = configFor(directory)
    await expect(startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models }))
      .rejects.toMatchObject({ diagnostic: { stage: 'budget' } })
  })

  it('snapshots the path and the budget tag name onto the ledger row (D34/D35)', async () => {
    const directory = await workspace()
    await seed(directory, 10_000_000)
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models })
    expect((await chat(gateway.base)).status).toBe(200)
    await gateway.dispose()
    cleanup.pop()

    const rows = (await readFile(join(directory, 'usage.jsonl'), 'utf8'))
      .split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as {
        attribution?: Record<string, unknown>
      })
    expect(rows[0]?.attribution).toMatchObject({
      orgId: 'acme',
      path: 'acme',
      pathVersion: 1,
      budgetTagId: 'batch',
      budgetTagName: 'batch',
      principalType: 'user',
    })
  })

  it('the same window boundary is used by two instances over one counter', async () => {
    const directory = await workspace()
    await seed(directory, 10_000_000)
    const state: StateService = createMemoryStateService()
    const config = configFor(directory)
    const first = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => first.dispose())
    const second = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => second.dispose())

    expect((await chat(first.base)).status).toBe(200)
    expect((await chat(second.base)).status).toBe(200)
    // Both drew on the same daily counter: two settles of 9 micros.
    await eventually(async () => (await state.used(counterKey())) === 18_000)
  })

  it('warns for two budget tags in principal order, then dedups in the window', async () => {
    const directory = await workspace()
    await seedLimits(directory, [
      { id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', warnMicros: 400, hardMicros: ADMIT_HARD },
      { id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', warnMicros: 400, hardMicros: ADMIT_HARD },
    ])
    const key = {
      ...entitledApiKey({ key: 'sk-gw-budget-test', tenant: 'acme', principalId: 'developer' }),
      budgetTags: ['bt-a', 'bt-b'],
    }
    const gateway = await startGateway({
      config: configFor(directory, { key }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
    })
    cleanup.push(() => gateway.dispose())

    const first = await chat(gateway.base)
    expect(first.status).toBe(200)
    const entries = warningEntries(first)
    // One entry per crossed tag, in principal (snapshot) order: bt-a then bt-b.
    expect(entries).toHaveLength(2)
    expect(entries[0]).toContain('scope=budget-tag/bt-a')
    expect(entries[1]).toContain('scope=budget-tag/bt-b')
    for (const entry of entries) {
      expect(entry).toMatch(/scope=budget-tag\/bt-[ab]; remaining=\d+; window=\d{4}-\d{2}-\d{2}$/)
    }

    // The real store's once-per-(target, window) gate suppresses later repeats.
    expect(warningEntries(await chat(gateway.base))).toHaveLength(0)
    const third = await chat(gateway.base)
    expect(third.status).toBe(200)
    expect(warningEntries(third)).toHaveLength(0)
  })

  it('an active exception admits over the configured hard limit and names adjusted remaining', async () => {
    const directory = await workspace()
    const control = await seedLimits(directory, [{
      id: 'lim-bt', targetKind: 'budget_tag', targetId: 'bt',
      warnMicros: 400_000, hardMicros: REFUSE_HARD,
    }])
    // +600,000 raises the warning to 1,000,400 and the hard ceiling to
    // 1,100,000, both above the ~1,026,000 pre-flight estimate.
    const expiresAt = new Date(Date.now() + 2_000).toISOString()
    await control.createBudgetException({ orgId: 'acme' }, {
      id: 'exc-bt', targetKind: 'budget_tag', targetId: 'bt', window: 'daily',
      extraMicros: 600_000, expiresAt,
    })
    const key = {
      ...entitledApiKey({ key: 'sk-gw-budget-test', tenant: 'acme', principalId: 'developer' }),
      budgetTags: ['bt'],
    }
    const state = createMemoryStateService()
    // The base ceiling is already spent: only the exception's 600,000 of extra
    // headroom can admit the request, and without it the window has none.
    const seeded = await state.reserveMany([{ key: counterKey('budget_tag', 'bt'), dimension: 'spend', amount: REFUSE_HARD }], REFUSE_HARD)
    await state.settle(seeded, REFUSE_HARD)
    const gateway = await startGateway({
      config: configFor(directory, { key }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    const admitted = await chat(gateway.base)
    expect(admitted.status).toBe(200)
    const entries = warningEntries(admitted)
    expect(entries.length).toBeGreaterThan(0)
    expect(entries[0]).toContain('scope=budget-tag/bt')
    const remaining = Number(entries[0]!.match(/remaining=(\d+)/)?.[1])
    // The raised hard ceiling is 1,100,000; 500,000 has settled, so the warning
    // reports the 600,000 that remains rather than deducting this request's
    // reservation.
    expect(remaining).toBe(600_000)

    // Expiry is evaluated per request, so no reload is needed: the same
    // request is now over the configured hard limit and refused.
    await new Promise(resolve => setTimeout(resolve, 2_200))
    const refused = await chat(gateway.base)
    expect(refused.status).toBe(402)
    const body = await refused.json() as { error: { code: string } }
    expect(body.error.code).toBe('budget_exceeded')
  })

  it('reserves against the request\'s own max_tokens, not a fixed ceiling', async () => {
    // The warn threshold sits above a one-token request's bound but below a
    // 4,000-token one's, so the warning header tells which reservation was
    // taken. A fixed 1,024-token bound would cross it for both.
    const directory = await workspace()
    await seedLimits(directory, [{
      id: 'lim-batch', targetKind: 'budget_tag', targetId: 'batch',
      warnMicros: 100_000, hardMicros: 10_000_000,
    }])
    const gateway = await startGateway({
      config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models,
    })
    cleanup.push(() => gateway.dispose())

    expect((await chatWith(gateway.base, 1)).status).toBe(200)
    expect(warningEntries(await chatWith(gateway.base, 4_000)).length).toBeGreaterThan(0)
  })

  it('a limit smaller than the pre-flight bound is still spendable (the 28-micro case)', async () => {
    const directory = await workspace()
    // The audit's limit fits 28 micros; the request's worst case is ~1,026,000.
    // Before that, every such request was a 402 and the limit could never be spent.
    await seedLimits(directory, [{
      id: 'lim-batch', targetKind: 'budget_tag', targetId: 'batch', hardMicros: 28,
    }])
    const state = createMemoryStateService()
    const gateway = await startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(200)
    // The clamp held 28 micros; settlement released it to the real 9,000.
    await eventually(async () => (await state.used(counterKey())) === 9_000)
  })


  it('clamps a spend reservation to the headroom left and refuses only at zero', async () => {
    const directory = await workspace()
    await seed(directory, 100_000)
    const state = createMemoryStateService()
    // 60,000 of the limit is already settled, leaving 40,000 of headroom.
    await state.reserveMany([{
      key: counterKey(), dimension: 'spend', amount: 60_000, limit: 100_000,
    }], 60_000)
    const gateway = await startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    // ~53,000 micros of worst case fits the 100,000 limit but not the 40,000
    // left, so the request is granted the headroom rather than refused: a limit
    // a single request can never fill would otherwise be unspendable.
    expect((await chatWith(gateway.base, 50)).status).toBe(200)
    // Settlement releases the clamp to the provider's 9,000 micros: 60,000 of
    // settled spend plus this request's real cost.
    await eventually(async () => (await state.used(counterKey())) === 69_000)

    // A worst case larger than the whole limit is still admitted at the cap
    // (D2): 31,000 of headroom remains, so that is what is held.
    expect((await chatWith(gateway.base, 100_000)).status).toBe(200)
    await eventually(async () => (await state.used(counterKey())) === 78_000)

    // Only zero headroom refuses, and the refusal charges nothing.
    const full = await workspace()
    await seed(full, 100_000)
    const fullState = createMemoryStateService()
    await fullState.reserveMany([{
      key: counterKey(), dimension: 'spend', amount: 100_000, limit: 100_000,
    }], 100_000)
    const fullGateway = await startGateway({
      config: configFor(full),
      configPath: join(full, 'gateway.config.yaml'),
      models,
      state: fullState,
    })
    cleanup.push(() => fullGateway.dispose())
    expect((await chatWith(fullGateway.base, 10)).status).toBe(402)
    expect(await fullState.used(counterKey())).toBe(100_000)
  })


  it('H1: a key target hard limit refuses with targetKind=key and charges nothing', async () => {
    const directory = await workspace()
    const now = new Date().toISOString()
    await seedLimits(directory, [{
      id: 'lim-key', targetKind: 'key', targetId: 'dev-key', hardMicros: REFUSE_HARD,
    }], async (store) => {
      // The dev-key identity plugin pins every configured key's keyId to
      // `dev-key`; the control store validates that such a key exists.
      await store.saveKeyRecord({ orgId: 'acme' }, {
        id: 'dev-key', name: 'dev', environment: 'test',
        principalId: 'developer', principalType: 'user', orgId: 'acme',
        disabled: false, createdAt: now, updatedAt: now, secrets: [],
      })
    })
    const state = createMemoryStateService()
    await state.reserveMany([{
      key: counterKey('key', 'dev-key'), dimension: 'spend', amount: REFUSE_HARD,
    }], REFUSE_HARD)
    const gateway = await startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'key', targetId: 'dev-key', window: 'daily' })
    expect(await state.used(counterKey('key', 'dev-key'))).toBe(REFUSE_HARD)
  })

  it('H2: a principal target hard limit refuses with targetKind=principal', async () => {
    const directory = await workspace()
    await seedLimits(directory, [{
      id: 'lim-principal', targetKind: 'principal', targetId: 'developer', hardMicros: REFUSE_HARD,
    }])
    const state = createMemoryStateService()
    await state.reserveMany([{
      key: counterKey('principal', 'developer'), dimension: 'spend', amount: REFUSE_HARD,
    }], REFUSE_HARD)
    const gateway = await startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'principal', targetId: 'developer', window: 'daily' })
    expect(await state.used(counterKey('principal', 'developer'))).toBe(REFUSE_HARD)
  })

  it('H3: a unit target hard limit refuses with a path-named scope', async () => {
    const directory = await workspace()
    await seedLimits(directory, [{
      id: 'lim-unit', targetKind: 'unit', targetId: 'checkout', hardMicros: REFUSE_HARD,
    }], async (store) => {
      // `application` may not sit directly under `org` in the control tree;
      // give it a department parent. Enforcement uses the credential's own
      // path, so only the unit's existence is validated here.
      await store.createOrgUnit({ orgId: 'acme' }, {
        id: 'dept', parentId: 'acme', kind: 'department', name: 'dept',
      })
      await store.createOrgUnit({ orgId: 'acme' }, {
        id: 'checkout', parentId: 'dept', kind: 'application', name: 'checkout',
      })
    })
    const key = {
      ...entitledApiKey({ key: 'sk-gw-budget-test', tenant: 'acme', principalId: 'developer' }),
      application: 'checkout',
    }
    const state = createMemoryStateService()
    await state.reserveMany([{
      key: counterKey('unit', 'checkout'), dimension: 'spend', amount: REFUSE_HARD,
    }], REFUSE_HARD)
    const gateway = await startGateway({
      config: configFor(directory, { key }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'unit', targetId: 'checkout' })
    // A unit is named by the credential's materialized path, cut at the node.
    expect(body.error.details.scope).toBe('acme/checkout')
    expect(await state.used(counterKey('unit', 'checkout'))).toBe(REFUSE_HARD)
  })

  it('H4: a multi-tag AND gate refuses on the exhausted tag without charging either', async () => {
    const directory = await workspace()
    await seedLimits(directory, [
      { id: 'lim-a', targetKind: 'budget_tag', targetId: 'bt-a', warnMicros: 400, hardMicros: ADMIT_HARD },
      { id: 'lim-b', targetKind: 'budget_tag', targetId: 'bt-b', warnMicros: 400, hardMicros: REFUSE_HARD },
    ])
    const key = {
      ...entitledApiKey({ key: 'sk-gw-budget-test', tenant: 'acme', principalId: 'developer' }),
      budgetTags: ['bt-a', 'bt-b'],
    }
    const state = createMemoryStateService()
    // bt-b is exhausted; bt-a still has headroom. A refusal must not charge
    // either, so bt-a stays at zero.
    await state.reserveMany([{
      key: counterKey('budget_tag', 'bt-b'), dimension: 'spend', amount: REFUSE_HARD,
    }], REFUSE_HARD)
    const gateway = await startGateway({
      config: configFor(directory, { key }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'budget_tag', targetId: 'bt-b' })
    expect(String(body.error.details.scope)).toContain('budget-tag/bt-b')
    // The reservation is atomic: neither tag's live counter was charged.
    expect(await state.used(counterKey('budget_tag', 'bt-a'))).toBe(0)
    expect(await state.used(counterKey('budget_tag', 'bt-b'))).toBe(REFUSE_HARD)
  })

  it('O2: shipped spend is still reported after the gateway restarts', async () => {
    const directory = await workspace()
    const adminToken = 'budget-o2-admin'

    // Seed the budget into the control plane's own database, then close this
    // connection so the embedded control plane owns the file outright.
    const seedDb = new SqliteDatabase(join(directory, 'control.sqlite'))
    await ControlPlaneStore.migrate(seedDb)
    const seedStore = new ControlPlaneStore(seedDb)
    await seedStore.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'batch' })
    await seedStore.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-batch', targetKind: 'budget_tag', targetId: 'batch',
      window: 'daily', warnMicros: 400, hardMicros: ADMIT_HARD,
    })
    await seedDb.close()

    const control = await startControlPlane({
      config: {
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: {
          host: '127.0.0.1', port: 0,
          adminToken,
        } as ControlPlaneConfig,
      },
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const config = configFor(directory, {
      usageShip: { url: `${control.base}/admin/api`, token: adminToken, batchSize: 10 },
    })
    const first = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    expect((await chat(first.base)).status).toBe(200)

    await eventually(async () => {
      const body = await consumption(control.base, adminToken)
      return body.source === 'shipped'
        && body.entries.some(entry => entry.targetId === 'batch' && entry.spentMicros === SETTLED_MICROS)
    })

    // Restart the data plane: its in-process counters are gone, but the
    // shipped rows (and the persisted ledger) still report the same spend.
    await first.dispose()
    const second = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    cleanup.push(() => second.dispose())

    const after = await consumption(control.base, adminToken)
    expect(after.source).toBe('shipped')
    expect(after.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        targetKind: 'budget_tag', targetId: 'batch', spentMicros: SETTLED_MICROS,
      }),
    ]))
  })
})
