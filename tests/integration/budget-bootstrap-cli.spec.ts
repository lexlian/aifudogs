// SPDX-License-Identifier: Apache-2.0
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor } from '@aifudogs/gateway-registry'
import { startControlPlane } from '../../packages/cli/src/control.ts'
import { runBudgets } from '../../packages/cli/src/budgets.ts'
import type { BudgetsCommandShape } from '../../packages/cli/src/budgets.ts'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The one-shot budget bootstrap, end to end (D32 §7).
 *
 * `budgets sync` is an idempotent applier over the control plane's admin API.
 * The snapshot it reads back is **unsigned** (six-key design §3): the gateway
 * config bundle is the only signed budget channel, so the command writes no
 * signed cache and reports the control plane's content digest instead. A data
 * plane pointed at the same control database enforces the seeded limit.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-budget-bootstrap-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

function configFor(directory: string, database: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'dev' },
    controlPlane: {
      port: 0,
      adminToken: 'bootstrap-admin',
    },
    apiKeys: [entitledApiKey({
      key: 'sk-gw-bootstrap-test',
      tenant: 'dev',
      principalId: 'developer',
      budgetTag: 'batch',
    })],
    budgets: {
      source: 'control-db',
      database,
      orgs: ['dev'],
    },
  }
}

const budgetsYaml = [
  'version: 1',
  'org: dev',
  'tags:',
  '  - id: batch',
  '    name: batch',
  'limits:',
  '  - targetKind: budget_tag',
  '    targetId: batch',
  '    window: daily',
  '    warnMicros: 100',
  '    hardMicros: 500',
  'rateLimits: []',
  'exceptions: []',
  '',
].join('\n')

const models: ModelDescriptor[] = [{
  id: 'mock-chat',
  capabilities: ['chat'],
  targets: [{ provider: 'mock', weight: 1 }],
  pricing: { inputPer1k: 1, outputPer1k: 1 },
}]

async function chat(base: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-bootstrap-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
  })
}

function command(sub: BudgetsCommandShape['sub'], file: string): BudgetsCommandShape {
  return { sub, json: true, file, dryRun: false }
}

describe('budgets sync bootstrap', () => {
  it('seeds from a file, reports the unsigned snapshot, and enforces from the control database', async () => {
    const directory = await workspace()
    const cachePath = join(directory, 'budgets.snapshot.json')
    const config = configFor(directory, join(directory, 'control.sqlite'))
    const control = await startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => control.dispose())

    const file = join(directory, 'budgets.yaml')
    await writeFile(file, budgetsYaml)
    const options = {
      url: control.base,
      token: 'bootstrap-admin',
      org: 'dev',
      cachePath,
    }

    // Dry run changes nothing: no rows in the control plane, no cache written.
    await runBudgets({ ...command('sync', file), dryRun: true }, options)
    await expect(access(cachePath)).rejects.toThrow()
    const shown: unknown[] = []
    await runBudgets({ ...command('show', file) }, { ...options, writeJson: value => shown.push(value) })
    expect(shown[0]).toMatchObject({ ok: true, counts: { tags: 0, limits: 0, rateLimits: 0 } })

    // A sync seeds the tag and the limit and reports the content id the control
    // plane computed. No signed cache exists to write.
    expect(await runBudgets(command('sync', file), options)).toBe(0)
    await expect(access(cachePath)).rejects.toThrow()
    const applied: unknown[] = []
    await runBudgets({ ...command('sync', file) }, { ...options, writeJson: value => applied.push(value) })
    expect(applied[0]).toMatchObject({ org: 'dev', counts: { tags: 1, limits: 1 } })

    // A second sync converges: no duplicate limit.
    const after: unknown[] = []
    await runBudgets({ ...command('show', file) }, { ...options, writeJson: value => after.push(value) })
    expect(after[0]).toMatchObject({ ok: true, counts: { tags: 1, limits: 1 } })

    // The data plane reads the same control database: the shipped 500-micro
    // limit is already spent, so the request is refused before any provider
    // call (a request admits at the cap while headroom remains; an exhausted
    // window is the deterministic refusal).
    const state = createMemoryStateService()
    await state.reserveMany([{
      key: budgetKey('dev', 'daily', 'budget_tag', 'batch', windowStart('daily', new Date(), '', 'UTC')),
      dimension: 'spend',
      amount: 500,
    }], 500)
    const gateway = await startGateway({
      config: configFor(directory, join(directory, 'control.sqlite')),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      state,
    })
    cleanup.push(() => gateway.dispose())
    const response = await chat(gateway.base)
    expect(response.status).toBe(402)
    const body = await response.json() as { error: { code: string; details: Record<string, unknown> } }
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.details).toMatchObject({ targetKind: 'budget_tag', targetId: 'batch' })
  })

  it('refuses to write a snapshot for an empty budget set', async () => {
    const directory = await workspace()
    const config = configFor(directory, join(directory, 'control.sqlite'))
    const control = await startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => control.dispose())
    const file = join(directory, 'empty.yaml')
    await writeFile(file, 'version: 1\norg: dev\nlimits: []\n')

    await expect(runBudgets(command('sync', file), {
      url: control.base,
      token: 'bootstrap-admin',
      org: 'dev',
      cachePath: join(directory, 'budgets.snapshot.json'),
    })).rejects.toThrow(/no budget rows/)
  })
})
