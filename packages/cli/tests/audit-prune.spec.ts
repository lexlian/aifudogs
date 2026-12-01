// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import { helpText, parseArgs, UsageError } from '../src/args.ts'
import type { Command } from '../src/args.ts'
import type { AuditPruneCommand } from '../src/audit-prune.ts'
import { runControlAuditPrune } from '../src/audit-prune.ts'
import { loadConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'

/** `aifudogs control audit-prune` — attributed, idempotent retention. */

const BEFORE = '2026-06-01T00:00:00.000Z'

beforeAll(async () => {
  await initI18n('en')
})

/** The prune command, narrowed. */
function prune(argv: readonly string[]): Extract<Command, { sub: 'audit-prune' }> {
  const command = parseArgs(['control', 'audit-prune', ...argv])
  if (command.kind !== 'control' || command.sub !== 'audit-prune') throw new Error('not an audit-prune command')
  return command
}

describe('parsing control audit-prune', () => {
  it('parses the cut-off, actor and JSON flag', () => {
    expect(prune(['--before', BEFORE, '--actor', 'ops', '--json'])).toEqual({
      kind: 'control',
      sub: 'audit-prune',
      json: true,
      before: BEFORE,
      actor: 'ops',
    })
  })

  it('accepts the --before=value form and an offset ISO timestamp', () => {
    expect(prune(['--before=2026-06-01T12:00:00+08:00']).before).toBe('2026-06-01T12:00:00+08:00')
  })

  it('refuses a non-ISO timestamp before opening a database', () => {
    expect(() => prune(['--before', 'yesterday'])).toThrow(UsageError)
    expect(() => prune(['--before', '2026-13-45T00:00:00Z'])).toThrow(UsageError)
  })

})

describe('the prune command', () => {
  /** A temporary workspace with a config and a control database. */
  async function workspace(): Promise<{ config: CliConfig; directory: string }> {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-prune-'))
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
    return { config: loadConfig(configPath).config, directory }
  }

  /** Seed one row before the cut-off, one at it, and one after it. */
  async function seed(directory: string): Promise<void> {
    const database = new SqliteDatabase(join(directory, 'control.sqlite'))
    await ControlPlaneStore.migrate(database)
    const audit = new SqliteAdminAudit(database)
    const common = {
      orgId: 'acme',
      scope: 'acme',
      outcome: 'allow' as const,
      action: 'key:read:key',
      payload: '{}',
    }
    await audit.append({ ...common, requestId: 'old', actor: 'old-actor', target: 'old', at: '2000-01-01T00:00:00.000Z' })
    await audit.append({ ...common, requestId: 'boundary', actor: 'boundary-actor', target: 'boundary', at: BEFORE })
    await audit.append({ ...common, requestId: 'future', actor: 'future-actor', target: 'future', at: '2099-01-01T00:00:00.000Z' })
    await database.close()
  }

  /** Every entry left in the trail, newest first. */
  async function rows(directory: string) {
    const database = new SqliteDatabase(join(directory, 'control.sqlite'))
    try {
      return await new SqliteAdminAudit(database).query({ orgId: 'acme' }, { limit: 1000 })
    } finally {
      await database.close()
    }
  }

  /** Run the command and capture its JSON. */
  async function run(config: CliConfig, args: readonly string[]) {
    const written: string[] = []
    // Every JSON branch writes through printJson/console.log, which adds
    // the one trailing newline the old stdout.write printer wrote itself.
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      written.push(`${args.map(String).join(' ')}\n`)
    })
    try {
      const code = await runControlAuditPrune(prune(args) as AuditPruneCommand, config)
      return { code, json: JSON.parse(written.join('')) as Record<string, unknown> }
    } finally {
      spy.mockRestore()
    }
  }

  it('deletes only rows before the cut-off, records the prune, and is a no-op the second time', async () => {
    const { config, directory } = await workspace()
    await seed(directory)
    try {
      const first = await run(config, ['--before', BEFORE, '--actor', 'ops', '--json'])
      expect(first.code).toBe(0)
      expect(first.json).toMatchObject({ orgId: 'acme', before: BEFORE, deleted: 1 })

      const after = await rows(directory)
      const actors = after.map(entry => entry.actor)
      expect(actors).not.toContain('old-actor')
      expect(actors).toContain('boundary-actor') // `at < before` is strict
      expect(actors).toContain('future-actor')

      const entry = after.find(row => row.action === 'audit:prune')
      expect(entry).toMatchObject({
        actor: 'ops',
        target: BEFORE,
        outcome: 'allow',
        scope: 'acme',
      })
      expect(JSON.parse(entry!.payload)).toEqual({ deleted: 1 })

      const second = await run(config, ['--before', BEFORE, '--actor', 'ops', '--json'])
      expect(second.code).toBe(0)
      expect(second.json).toMatchObject({ deleted: 0 })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('defaults the actor to cli and works when the database does not exist yet', async () => {
    const { config, directory } = await workspace()
    try {
      const result = await run(config, ['--before', BEFORE, '--json'])
      expect(result.code).toBe(0)
      expect(result.json).toMatchObject({ deleted: 0, actor: 'cli' })
      const after = await rows(directory)
      expect(after).toHaveLength(1)
      expect(after[0]).toMatchObject({ actor: 'cli', action: 'audit:prune', target: BEFORE })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('fails loudly when --before is missing', async () => {
    const { config, directory } = await workspace()
    try {
      await expect(runControlAuditPrune(prune([]) as AuditPruneCommand, config))
        .rejects.toThrow(UsageError)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
