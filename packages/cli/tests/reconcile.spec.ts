// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { helpText, parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import { controlDatabasePath, runControlReconcile } from '../src/reconcile.ts'
import type { ReconcileCommand } from '../src/reconcile.ts'
import { loadConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'

/** `aifudogs control reconcile` — the nightly job's argument surface. */

beforeAll(async () => {
  await initI18n('en')
})

/** The reconcile command, narrowed. */
function reconcile(argv: readonly string[]): Extract<Command, { sub: 'reconcile' }> {
  const command = parseArgs(['control', 'reconcile', ...argv])
  if (command.kind !== 'control' || command.sub !== 'reconcile') throw new Error('not a reconcile command')
  return command
}

describe('parsing control reconcile', () => {
  it('parses a run', () => {
    expect(reconcile(['--period', '2026-10', '--invoice', 'invoice.json', '--actor', 'ops', '--json'])).toEqual({
      kind: 'control',
      sub: 'reconcile',
      json: true,
      accept: false,
      status: false,
      period: '2026-10',
      invoice: 'invoice.json',
      actor: 'ops',
    })
  })

  it('parses a percentage or a ratio threshold', () => {
    expect(reconcile(['--threshold', '0.5%']).threshold).toBeCloseTo(0.005, 12)
    expect(reconcile(['--threshold', '0.004']).threshold).toBe(0.004)
    expect(reconcile([]).threshold).toBeUndefined()
  })

  it('parses the accept and status forms', () => {
    expect(reconcile(['--accept', '--actor', 'cfo', '--reason', 'credit note'])).toMatchObject({
      accept: true,
      status: false,
      actor: 'cfo',
      reason: 'credit note',
    })
    expect(reconcile(['--status', '--period', '2026-10', '--json'])).toMatchObject({
      accept: false,
      status: true,
      period: '2026-10',
      json: true,
    })
  })

  it('rejects a malformed period and a non-numeric threshold with the next step', () => {
    expect(() => reconcile(['--period', 'October'])).toThrow(/YYYY-MM/)
    expect(() => reconcile(['--threshold', 'half'])).toThrow(UsageError)
    expect(() => reconcile(['--threshold', '-1'])).toThrow(UsageError)
  })

  it('still rejects an unknown control subcommand', () => {
    expect(() => parseArgs(['control', 'wat'])).toThrow(/expected "serve", "reconcile", "audit-prune" or "upgrade-registry-bundle"/)
  })

})

describe('the job database', () => {
  it('resolves the same default the control plane uses', () => {
    const config: CliConfig = { dataDir: 'state', accessPolicy: { org: 'acme' } }
    expect(controlDatabasePath(config)).toBe(`${process.cwd()}/state/control.sqlite`)
    expect(controlDatabasePath({ dataDir: 'state', controlPlane: { database: '/tmp/x.sqlite' } }))
      .toBe('/tmp/x.sqlite')
  })
})

describe('the invoice document', () => {
  /** A temporary workspace with a config and a database. */
  async function workspace(): Promise<{ config: CliConfig; configPath: string; directory: string }> {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-invoice-'))
    const configPath = join(directory, 'gateway.config.yaml')
    await writeFile(configPath, dump({
      bootstrap: {
        instanceId: 'test-gateway',
        dataDir: directory,
        controlPlane: { database: join(directory, 'control.sqlite') },
      },
      deploymentConfig: {},
      accessPolicy: { org: 'acme' },
      modelRegistry: { authority: 'control-db', seed: 'registry.yaml' },
      priceCatalog: { authority: 'report' },
    }, { noRefs: true }))
    return { config: loadConfig(configPath).config, configPath, directory }
  }

  /** Seed one priced October row. */
  async function seed(directory: string): Promise<void> {
    const database = new SqliteDatabase(join(directory, 'control.sqlite'))
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await store.upsertUsage({ orgId: 'acme' }, [{
      requestId: 'req-1',
      tenant: 'acme',
      model: 'mock-chat',
      usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
      estimated: false,
      outcome: 'completed',
      aborted: false,
      terminatedByGuardrail: false,
      startedAt: '2026-10-05T10:00:00.000Z',
      completedAt: '2026-10-05T10:00:01.000Z',
      durationMs: 10,
      costMicros: 1_000,
      skuId: 'mock:mock-chat:-:-:text',
    }])
    await database.close()
  }

  /** Run the command and capture its JSON. */
  async function run(config: CliConfig, args: readonly string[]): Promise<{ code: number; json: Record<string, unknown> }> {
    const written: string[] = []
    // Every JSON branch writes through printJson/console.log, which adds
    // the one trailing newline the old stdout.write printer wrote itself.
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      written.push(`${args.map(String).join(' ')}\n`)
    })
    try {
      const code = await runControlReconcile(parseArgs(['control', 'reconcile', ...args]) as ReconcileCommand, config)
      return { code, json: JSON.parse(written.join('')) as Record<string, unknown> }
    } finally {
      spy.mockRestore()
    }
  }

  it('takes the month from the invoice document when --period is omitted', async () => {
    const { config, directory } = await workspace()
    await seed(directory)
    const invoice = join(directory, 'invoice.json')
    await writeFile(invoice, JSON.stringify({
      period: '2026-10',
      lines: [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }],
    }))
    const result = await run(config, ['--invoice', invoice, '--actor', 'job', '--json'])
    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ period: '2026-10', outcome: 'reconciled' })
    await rm(directory, { recursive: true, force: true })
  })

  it('refuses an invoice for a different month than the one asked for', async () => {
    const { config, directory } = await workspace()
    const invoice = join(directory, 'invoice.json')
    await writeFile(invoice, JSON.stringify({
      period: '2026-10',
      lines: [{ skuId: 'mock:mock-chat:-:-:text', costMicros: 1_000 }],
    }))
    await expect(run(config, ['--period', '2026-09', '--invoice', invoice, '--actor', 'job', '--json']))
      .rejects.toThrow(/the invoice is for 2026-10/)
    await rm(directory, { recursive: true, force: true })
  })

  it('rejects a missing file, invalid JSON, and a malformed line', async () => {
    const { config, directory } = await workspace()
    const bad = join(directory, 'bad.json')
    await writeFile(bad, '{ not json')
    const wrongLine = join(directory, 'line.json')
    await writeFile(wrongLine, JSON.stringify({ lines: [{ skuId: 'x', costMicros: -1 }] }))
    await expect(run(config, ['--period', '2026-10', '--invoice', join(directory, 'none.json'), '--json']))
      .rejects.toThrow(/could not be read/)
    await expect(run(config, ['--period', '2026-10', '--invoice', bad, '--json']))
      .rejects.toThrow(/not valid JSON/)
    await expect(run(config, ['--period', '2026-10', '--invoice', wrongLine, '--json']))
      .rejects.toThrow(/invoice line 1/)
    await rm(directory, { recursive: true, force: true })
  })
})
