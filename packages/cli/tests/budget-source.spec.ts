// SPDX-License-Identifier: Apache-2.0
/**
 * One budget resolver for the CLI and the data plane.
 *
 * `budgets show` and `serve` used to re-derive the same section: two source
 * defaults, two refusals and two org filters. The gate is that both readers
 * give the same verdict, and that the reader actually uses the resolved
 * database, URL, token and organization rather than the raw section.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import type { CliConfig } from '../src/config.ts'
import { budgetsConfig } from '../src/config.ts'
import { budgetSnapshotSourceOf } from '../src/serve.ts'

const PATH = '/tmp/gateway.config.yaml'
const directories: string[] = []

beforeAll(async () => { await initI18n('en') })

afterEach(async () => {
  vi.unstubAllGlobals()
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-budget-source-'))
  directories.push(directory)
  return directory
}

/** A control database with one budget tag and limit per organization. */
async function seededControlDatabase(directory: string, orgs: readonly string[]): Promise<string> {
  const path = join(directory, 'control.sqlite')
  const database = new SqliteDatabase(path)
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database)
  for (const org of orgs) {
    await store.createBudgetTag({ orgId: org }, { id: `tag-${org}`, name: `tag-${org}` })
    await store.createBudgetLimit({ orgId: org }, {
      id: `lim-${org}`,
      targetKind: 'budget_tag',
      targetId: `tag-${org}`,
      window: 'daily',
      hardMicros: 1_000,
    })
  }
  database.close()
  return path
}

describe('both readers give the same verdict', () => {
  /** Run a resolver, reporting either its value or its refusal. */
  function attempt<T>(read: () => T): { readonly value?: T; readonly error?: unknown } {
    try {
      return { value: read() }
    } catch (error) {
      return { error }
    }
  }

  /** A config the two readers can be fed. */
  const cases: ReadonlyArray<{ readonly name: string; readonly config: CliConfig }> = [
    { name: 'no section', config: {} },
    { name: 'disabled', config: { budgets: { enabled: false } } },
    { name: 'an unknown transport', config: { budgets: { source: 'magic' } as unknown as CliConfig['budgets'] } },
    { name: 'an incomplete HTTP source', config: { budgets: { source: 'http' } } },
    { name: 'a control database', config: { budgets: { source: 'control-db' } } },
    { name: 'an HTTP source', config: { budgets: { source: 'http', url: 'http://control', token: 't' } } },
  ]

  it('accepts and refuses the same configurations', () => {
    for (const { name, config } of cases) {
      const resolved = attempt(() => budgetsConfig(config, PATH, 'state'))
      const served = attempt(() => budgetSnapshotSourceOf(config, PATH))
      expect(served.value === undefined, name).toBe(resolved.value === undefined)
      expect(served.error !== undefined, name).toBe(resolved.error !== undefined)
      if (resolved.error !== undefined) {
        expect((served.error as Error).message, name).toBe((resolved.error as Error).message)
      }
    }
  })

  it('refuses an unknown transport with the shared message', () => {
    const config = { budgets: { source: 'magic' } } as unknown as CliConfig
    expect(() => budgetsConfig(config, PATH, 'state')).toThrow(/budgets.source/)
    expect(() => budgetSnapshotSourceOf(config, PATH)).toThrow(/budgets.source/)
  })
})

describe('the snapshot reader uses the resolved transport', () => {
  it('reads the configured organization, not every organization', async () => {
    const directory = await workspace()
    const database = await seededControlDatabase(directory, ['acme', 'beta'])
    const config: CliConfig = {
      dataDir: directory,
      accessPolicy: { org: 'acme' },
      budgets: { source: 'control-db', database },
    }
    const source = budgetSnapshotSourceOf(config, PATH)
    expect(source).toBeDefined()
    const snapshot = await source!.read()
    expect(snapshot.limits.map(limit => limit.id)).toEqual(['lim-acme'])
    await source!.close()
  })

  it('defaults the database the resolver names', async () => {
    const directory = await workspace()
    const config: CliConfig = { dataDir: directory, budgets: {} }
    const source = budgetSnapshotSourceOf(config, PATH)
    // The default path does not exist yet, so the outage is explicit.
    expect(source).toBeDefined()
    await expect(source!.read()).rejects.toThrow(`no control database at ${join(directory, 'control.sqlite')}`)
  })

  it('posts the resolved URL and token for an HTTP source', async () => {
    const calls: Array<{ url: string; authorization: string | undefined }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
      })
      return { ok: true, status: 200, json: async () => ({ snapshot: { generation: 7 } }) }
    }))
    const config: CliConfig = { budgets: { source: 'http', url: 'http://control/', token: 'secret' } }
    const source = budgetSnapshotSourceOf(config, PATH)
    expect(await source!.read()).toMatchObject({ generation: 7 })
    expect(calls).toEqual([{
      url: 'http://control/admin/budgets/snapshot',
      authorization: 'Bearer secret',
    }])
  })
})
