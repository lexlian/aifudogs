// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, rateLimitKey, windowStart } from '@aifudogs/gateway-budget'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { eventually } from './helpers/eventually.ts'

/**
 * RPM/TPM limits through a live HTTP gateway (R1–R4).
 *
 * The plugin suites prove the reservation maths; these cases prove the
 * composition: a rate limit committed in the control plane reaches the data
 * plane, the second request of a minute becomes a 429 `rate_limited` with a
 * caller-facing scope, and a refusal never charges a counter. TPM is settled
 * to the provider's real tokens, never left at the pre-flight estimate.
 */

const cleanup: Array<() => Promise<void>> = []
const KEY = 'sk-gw-rate-test'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-rate-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** One rate-limit row to seed. */
interface RateSeed {
  readonly id: string
  readonly targetId: string
  readonly rpm?: number
  readonly tpm?: number
}

/**
 * Seed a control database with budget tags, an optional generous spend ceiling
 * and the rate limits under test.
 */
async function seed(
  directory: string,
  tags: readonly string[],
  rates: readonly RateSeed[],
  hardMicros?: number,
): Promise<void> {
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  cleanup.push(() => database.close())
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  for (const id of tags) await store.createBudgetTag({ orgId: 'acme' }, { id, name: id })
  if (hardMicros !== undefined) {
    await store.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-spend',
      targetKind: 'budget_tag',
      targetId: tags[0]!,
      window: 'daily',
      warnMicros: 0,
      hardMicros,
    })
  }
  for (const rate of rates) {
    await store.createRateLimit({ orgId: 'acme' }, {
      id: rate.id,
      targetKind: 'budget_tag',
      targetId: rate.targetId,
      ...(rate.rpm === undefined ? {} : { rpm: rate.rpm }),
      ...(rate.tpm === undefined ? {} : { tpm: rate.tpm }),
    })
  }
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
function configFor(
  directory: string,
  key = entitledApiKey({ key: KEY, tenant: 'acme', principalId: 'developer', budgetTag: 'batch' }),
): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [key],
    budgets: {
      source: 'control-db',
      database: join(directory, 'control.sqlite'),
      orgs: ['acme'],
    },
  }
}

/** One chat request. */
async function chat(base: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
  })
}

/** The tag's spend counter for today. */
function spendKey(id: string): string {
  return budgetKey('acme', 'daily', 'budget_tag', id, windowStart('daily', new Date(), '', 'UTC'))
}

/** The tag's minute counters. */
function rpmKey(id: string): string {
  return rateLimitKey('acme', 'rpm', 'budget_tag', id, new Date())
}

function tpmKey(id: string): string {
  return rateLimitKey('acme', 'tpm', 'budget_tag', id, new Date())
}

/** The 429 body, typed at the one boundary the test cares about. */
async function refusal(response: Response): Promise<{ error: { code: string; details: Record<string, unknown> } }> {
  return response.json() as Promise<{ error: { code: string; details: Record<string, unknown> } }>
}

describe('budget rate limits over HTTP (R1–R4)', () => {
  it('R1: refuses the second request in the same UTC minute with a 429 rate_limited and charges no spend', async () => {
    const directory = await workspace()
    await seed(directory, ['batch'], [{ id: 'rate-batch', targetId: 'batch', rpm: 1 }], 10_000_000)
    const state = createMemoryStateService()
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(200)
    await eventually(() => state.used(spendKey('batch')) === 9_000)

    const response = await chat(gateway.base)
    expect(response.status).toBe(429)
    // The local limiter knows when its UTC-minute bucket turns over, so the
    // documented header is present: whole seconds, never zero.
    const retryAfter = response.headers.get('retry-after')
    expect(retryAfter).not.toBeNull()
    const seconds = Number(retryAfter)
    expect(Number.isInteger(seconds)).toBe(true)
    expect(seconds).toBeGreaterThanOrEqual(1)
    expect(seconds).toBeLessThanOrEqual(60)
    const body = await refusal(response)
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details).toMatchObject({
      scope: 'RPM budget-tag/batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      window: 'minute',
      limit: 1,
      used: 1,
      requested: 1,
    })
    // The refusal is a gateway control decision, not an upstream fault: it does
    // not inflate the provider-error counter the operator alerts on.
    const scrape = await (await fetch(`${gateway.base}/metrics`)).text()
    expect(scrape).not.toMatch(/gateway_provider_error_total\{[^}]*code="rate_limited"/)
    expect(scrape).toMatch(/gateway_phase_refusal_total\{[^}]*phase="budget"[^}]*reason="rate_limited"[^}]*\}\s+1/)
    // The refusal took no reservation: one settled request, not two.
    expect(state.used(spendKey('batch'))).toBe(9_000)
    expect(state.used(rpmKey('batch'))).toBe(1)
  })

  it('R2: settles TPM to the provider tokens and refuses the next request over the same minute limit', async () => {
    const directory = await workspace()
    // The pre-flight estimate is the prompt plus the composition root's 1,024
    // output-token ceiling, so a TPM below that would refuse the first request
    // before it is ever estimated. 1,030 admits it and refuses the second once
    // the settled 9 tokens are counted.
    await seed(directory, ['batch'], [{ id: 'rate-batch', targetId: 'batch', tpm: 1_030 }])
    const state = createMemoryStateService()
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(200)
    await eventually(() => state.used(tpmKey('batch')) === 9)
    // 3 input + 6 output real tokens, not the 34-token pre-flight estimate.
    expect(state.used(tpmKey('batch'))).toBe(9)

    const response = await chat(gateway.base)
    expect(response.status).toBe(429)
    const body = await refusal(response)
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details).toMatchObject({
      scope: 'TPM budget-tag/batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      limit: 1_030,
      used: 9,
    })
    expect((body.error.details.requested as number)).toBeGreaterThan(9)
    // A refusal is not a consumption: the settled token count stands.
    expect(state.used(tpmKey('batch'))).toBe(9)
  })

  it('R3: names the blocking dimension when RPM and TPM guard one target', async () => {
    const directory = await workspace()
    // One row per target: a combined row carries both dimensions.
    await seed(directory, ['batch'], [
      { id: 'rate-both', targetId: 'batch', rpm: 1, tpm: 1_030 },
    ], 10_000_000)
    const state = createMemoryStateService()
    const gateway = await startGateway({ config: configFor(directory), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(200)
    await eventually(() => state.used(tpmKey('batch')) === 9)

    const response = await chat(gateway.base)
    expect(response.status).toBe(429)
    const body = await refusal(response)
    expect(body.error.code).toBe('rate_limited')
    // The shared renderer gives the rate refusal the same `budget-tag/<id>`
    // label a spend refusal uses, prefixed by the limit's dimensions. The
    // limit/used/requested identify the counter that actually blocked: RPM
    // (one request), not TPM (which settled to 9 tokens).
    expect(body.error.details).toMatchObject({
      scope: 'RPM/TPM budget-tag/batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      limit: 1,
      used: 1,
      requested: 1,
    })
    expect(state.used(rpmKey('batch'))).toBe(1)
    expect(state.used(tpmKey('batch'))).toBe(9)
  })

  it('R4: names the second tag when its RPM is exhausted', async () => {
    const directory = await workspace()
    await seed(directory, ['bt-a', 'bt-b'], [
      { id: 'rate-a', targetId: 'bt-a', rpm: 10 },
      { id: 'rate-b', targetId: 'bt-b', rpm: 1 },
    ])
    const key = {
      ...entitledApiKey({ key: KEY, tenant: 'acme', principalId: 'developer' }),
      budgetTags: ['bt-a', 'bt-b'],
    }
    const state = createMemoryStateService()
    const gateway = await startGateway({ config: configFor(directory, key), configPath: join(directory, 'gateway.config.yaml'), models, state })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base)).status).toBe(200)
    const response = await chat(gateway.base)
    expect(response.status).toBe(429)
    const body = await refusal(response)
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.details).toMatchObject({
      scope: 'RPM budget-tag/bt-b',
      targetKind: 'budget_tag',
      targetId: 'bt-b',
      limit: 1,
      used: 1,
      requested: 1,
    })
    // The atomic reservation charged neither tag on the refused request.
    expect(state.used(rpmKey('bt-a'))).toBe(1)
    expect(state.used(rpmKey('bt-b'))).toBe(1)
  })
})
