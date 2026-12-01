// SPDX-License-Identifier: Apache-2.0
/**
 * One advisor envelope, three transports.
 *
 * `aifudogs cache advisor --json`, the data plane's
 * `GET /admin/api/cache/economics` (which serves the CLI adapter's answer), and
 * the control plane's `GET /admin/api/admin/cache/economics` must ship the same
 * bytes for the same rate card. The fallback chain and the envelope are owned
 * by `@aifudogs/gateway-cache`; each adapter only supplies a price lookup.
 *
 * Both APIs are called in-process — no listener is started.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { economicsFor as sharedEconomicsFor } from '@aifudogs/gateway-cache'
import type { CachePriceLookup } from '@aifudogs/gateway-cache'
import { createHmacSigner } from '@aifudogs/gateway-plugin'
import { PolicyEvaluator, compilePolicyBundle } from '@aifudogs/gateway-policy'
import type { PolicyDocument, Subject } from '@aifudogs/gateway-policy'
import {
  ControlPlaneApi,
  ControlPlaneStore,
  MemorySessionStore,
  SqliteAdminAudit,
  SqliteDatabase,
} from '@aifudogs/gateway-control'
import type { ApiRequest, RegistryPublicationPort, RegistryPublishedSnapshot } from '@aifudogs/gateway-control'
import { economicsFor as cliEconomicsFor } from '../src/commands/cache.ts'

const signer = createHmacSigner('advisor-envelope-test')
const directories: string[] = []

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'advisor-envelope-'))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/**
 * A card with neither `cacheWrite5mPer1k` nor `cacheReadPer1k`: the write
 * multiplier must fall back to `cacheWritePer1k`, and the read multiplier to
 * the input rate — which is the branch with the exact reason literal.
 */
const FALLBACK_CARD = {
  inputPer1k: 0.02,
  outputPer1k: 0.04,
  cacheWritePer1k: 0.025,
} as const

/** A card that falls back only on the write side and has a real read discount. */
const DISCOUNT_CARD = {
  inputPer1k: 0.00015,
  outputPer1k: 0.0006,
  cacheReadPer1k: 0.000015,
  cacheWritePer1k: 0.00018,
} as const

function registryYaml(id: string, card: Record<string, number>): string {
  const lines = Object.entries(card).map(([key, value]) => `      ${key}: ${value}`)
  return [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    `  - id: ${id}`,
    '    capabilities: [chat]',
    '    priceSource: registry',
    '    pricing:',
    ...lines,
    '    targets:',
    '      - provider: mock',
    '',
  ].join('\n')
}

const lookupFor = (id: string, card: Record<string, number>): CachePriceLookup =>
  model => model === id ? card : undefined

function document(): PolicyDocument {
  return {
    roles: [{ name: 'admin', actions: ['*'], resources: ['*'] }],
    grants: [{ principalId: 'admin@acme', role: 'admin', scope: 'acme' }],
    denies: [],
    abac: [],
  }
}

async function controlEnvelope(id: string, card: Record<string, number>, prefixTokens: number, calls: number): Promise<unknown> {
  const snapshot: RegistryPublishedSnapshot = {
    format: 1,
    alg: 'Ed25519',
    generation: 3,
    providers: [],
    models: [{ id, pricing: card }],
    signature: 'test',
  }
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  const registry: RegistryPublicationPort = {
    signer,
    current: () => snapshot,
    publish: async () => { throw new Error('not used') },
  }
  const sessions = new MemorySessionStore()
  const minted = await sessions.create({ principalId: 'admin@acme', principalType: 'user', orgId: 'acme', roles: [] })
  const api = new ControlPlaneApi({
    store: new ControlPlaneStore(database),
    audit: new SqliteAdminAudit(database),
    policy: await PolicyEvaluator.create(compilePolicyBundle(1, document(), signer), { signer }),
    registry,
    authenticate: async (headers): Promise<Subject | undefined> => {
      const raw = headers.authorization
      const token = typeof raw === 'string' ? raw.replace(/^Bearer\s+/i, '') : undefined
      return token === undefined ? undefined : sessions.resolve(token)
    },
  })
  const request: ApiRequest = {
    method: 'GET',
    path: '/admin/cache/economics',
    headers: { authorization: `Bearer ${minted.token}` },
    query: { model: id, prefixTokens: String(prefixTokens), calls: String(calls) },
  }
  const response = await api.handle(request)
  expect(response.status).toBe(200)
  return response.body
}

describe('the advisor envelope is one set of bytes', () => {
  it('is byte-equal across the CLI, the data-plane adapter and the control route for a fallback card', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, registryYaml('fallback-chat', { ...FALLBACK_CARD }), 'utf8')

    const cli = JSON.stringify(cliEconomicsFor('fallback-chat', registry, 10_000, 5))
    // serve.ts hands this exact function to the data plane's cache economics
    // route, so its JSON is the bytes GET /admin/api/cache/economics returns.
    const shared = JSON.stringify(sharedEconomicsFor('fallback-chat', 10_000, 5, lookupFor('fallback-chat', { ...FALLBACK_CARD })))
    const control = JSON.stringify(await controlEnvelope('fallback-chat', { ...FALLBACK_CARD }, 10_000, 5))

    expect(cli).toBe(shared)
    expect(control).toBe(shared)

    const answer = JSON.parse(cli) as Record<string, unknown>
    expect(Object.keys(answer)).toEqual([
      'model', 'prefixTokens', 'calls', 'inputPer1M', 'writeMultiplier',
      'readMultiplier', 'worthwhile', 'breakEven', 'reason',
    ])
    expect(answer).toMatchObject({
      inputPer1M: 20,
      writeMultiplier: 1.25,
      readMultiplier: 1,
      worthwhile: false,
      breakEven: null,
      reason: 'the rate card prices cache reads at or above the input rate',
    })
  })

  it('is byte-equal for a discounted card, including the full cost envelope', async () => {
    const directory = await workspace()
    const registry = join(directory, 'registry.yaml')
    await writeFile(registry, registryYaml('discounted-chat', { ...DISCOUNT_CARD }), 'utf8')

    const cli = JSON.stringify(cliEconomicsFor('discounted-chat', registry, 100_000, 5))
    const shared = JSON.stringify(sharedEconomicsFor('discounted-chat', 100_000, 5, lookupFor('discounted-chat', { ...DISCOUNT_CARD })))
    const control = JSON.stringify(await controlEnvelope('discounted-chat', { ...DISCOUNT_CARD }, 100_000, 5))

    expect(cli).toBe(shared)
    expect(control).toBe(shared)

    const answer = JSON.parse(cli) as Record<string, unknown>
    expect(Object.keys(answer)).toEqual([
      'model', 'prefixTokens', 'calls', 'inputPer1M', 'writeMultiplier',
      'readMultiplier', 'noCacheMicros', 'cachedMicros', 'savingsMicros',
      'worthwhile', 'breakEven',
    ])
    expect(answer).toMatchObject({ readMultiplier: 0.1, worthwhile: true })
    expect((answer as { writeMultiplier: number }).writeMultiplier).toBeCloseTo(1.2, 12)
  })
})
