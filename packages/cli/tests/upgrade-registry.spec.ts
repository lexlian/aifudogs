// SPDX-License-Identifier: Apache-2.0
/**
 * The registry document migration (`aifudogs control upgrade-registry-bundle`).
 *
 * The registry bundle carries a format version. A control plane whose
 * persisted row still holds a format-1 or format-2 bundle refuses to start —
 * a named diagnostic, not a silent reseed, because a reseed publishes
 * generation 1 and that is a **downgrade** for every data plane that already
 * installed a later generation.
 *
 * The registry signing key is retired, so the upgrade is a format + shape
 * migration: it re-issues **the same generation** as an unsigned format-3
 * document with a content digest, carrying the virtual models the row
 * declared (or `registry.yaml` when a format-1 row had none), and audits it.
 */

import { describe, expect, it } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ControlPlaneStore, SqliteAdminAudit, SqliteDatabase } from '@aifudogs/gateway-control'
import { buildRegistryBundle, registryDocumentDigest } from '@aifudogs/gateway-registry'
import { Ed25519Signer } from '@aifudogs/gateway-audit'
import type { CliConfig } from '../src/config.ts'
import { upgradeRegistryBundle } from '../src/upgrade-registry.ts'

/** A deployment directory with a registry file and a config. */
function deployment(): {
  readonly dir: string
  readonly configPath: string
  readonly config: CliConfig
} {
  const dir = mkdtempSync(join(tmpdir(), 'aifudogs-registry-upgrade-'))
  const configPath = join(dir, 'gateway.config.yaml')
  writeFileSync(configPath, 'host: 127.0.0.1\n')
  writeFileSync(join(dir, 'registry.yaml'), [
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    '    baseUrl: http://127.0.0.1:9',
    'models:',
    '  - id: mock-chat',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    '        model: mock-chat',
    'virtualModels:',
    '  - id: v_chat',
    '    models:',
    '      - model: mock-chat',
    '',
  ].join('\n'))
  const config: CliConfig = {
    dataDir: join(dir, 'data'),
    controlPlane: {
      database: join(dir, 'data', 'control.sqlite'),
    },
  }
  return { dir, configPath, config }
}

/** Seed the control database with a legacy signed bundle row. */
async function seedLegacy(databasePath: string, format = 1): Promise<number> {
  mkdirSync(dirname(databasePath), { recursive: true })
  const database = new SqliteDatabase(databasePath)
  try {
    await ControlPlaneStore.migrate(database)
    await database.exec(`
      CREATE TABLE IF NOT EXISTS registry_bundle (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        generation INTEGER NOT NULL,
        bundle TEXT NOT NULL
      )
    `)
    const { privateKey } = generateKeyPairSync('ed25519')
    const signer = new Ed25519Signer({
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      kid: 'registry',
    })
    // A legacy envelope: signed by the (now retired) registry key, old format.
    const bundle = buildRegistryBundle({
      generation: 7,
      providers: [{ id: 'mock', protocol: 'openai', baseUrl: 'http://127.0.0.1:9' }],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock', model: 'mock-chat' }] }],
    }, signer) as unknown as Record<string, unknown>
    // An older envelope has no `virtualModels` field at all; a format-2 one
    // named the same list `groups`.
    const { virtualModels: _omitted, ...older } = bundle
    await database.run('INSERT INTO registry_bundle (singleton, generation, bundle) VALUES (1, ?, ?)', [
      7,
      JSON.stringify({ ...older, format }),
    ])
    return 7
  } finally {
    await database.close()
  }
}

/** Read the persisted bundle row. */
async function readRow(databasePath: string): Promise<{ generation: number; bundle: Record<string, unknown> } | undefined> {
  const database = new SqliteDatabase(databasePath)
  try {
    const row = await database.get<{ generation: number; bundle: string }>(
      'SELECT generation, bundle FROM registry_bundle WHERE singleton = 1',
    )
    if (row === undefined) return undefined
    return { generation: row.generation, bundle: JSON.parse(row.bundle) as Record<string, unknown> }
  } finally {
    await database.close()
  }
}

describe('the registry document migration', () => {
  it('migrates the same generation to unsigned format 3 and carries the virtual models', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)

    const result = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(true)
    expect(result.from).toBe(1)
    expect(result.to).toBe(3)
    // The generation must not move: generation 1 would be a downgrade.
    expect(result.generation).toBe(7)

    const row = await readRow(databasePath)
    expect(row?.generation).toBe(7)
    expect(row?.bundle.format).toBe(3)
    expect(row?.bundle.signature).toBe('')
    expect(row?.bundle.contentDigest).toBe(registryDocumentDigest(row!.bundle as never))
    const virtualModels = row?.bundle.virtualModels as { id: string }[]
    expect(virtualModels.map(virtualModel => virtualModel.id)).toEqual(['v_chat'])
    // The v2 field is gone: a format-3 reader refuses a bundle that carries it.
    expect(row?.bundle).not.toHaveProperty('groups')
  })

  it('migrates a format-2 row, dropping the v2 `groups` field', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    // A format-2 envelope still names the list `groups`; a format-3 reader
    // refuses it whole, so the migration is the only way forward (D87).
    await seedLegacy(databasePath, 2)
    const database = new SqliteDatabase(databasePath)
    try {
      const row = await database.get<{ bundle: string }>(
        'SELECT bundle FROM registry_bundle WHERE singleton = 1',
      )
      const parsed = JSON.parse(row!.bundle) as Record<string, unknown>
      parsed.format = 2
      parsed.groups = [{ id: 'v_row', models: [{ model: 'mock-chat' }] }]
      await database.run('UPDATE registry_bundle SET bundle = ? WHERE singleton = 1', [JSON.stringify(parsed)])
    } finally {
      await database.close()
    }

    const result = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(result.changed).toBe(true)
    expect(result.from).toBe(2)
    expect(result.to).toBe(3)
    const upgraded = await readRow(databasePath)
    expect(upgraded?.bundle.format).toBe(3)
    expect((upgraded?.bundle.virtualModels as { id: string }[]).map(entry => entry.id)).toEqual(['v_row'])
    expect(upgraded?.bundle).not.toHaveProperty('groups')
    expect(upgraded?.bundle.signature).toBe('')
  })

  it('keeps the virtual models the row was stored with, not the registry file', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath, 2)
    const database = new SqliteDatabase(databasePath)
    try {
      const row = await database.get<{ bundle: string }>(
        'SELECT bundle FROM registry_bundle WHERE singleton = 1',
      )
      const parsed = JSON.parse(row!.bundle) as Record<string, unknown>
      parsed.format = 2
      // A different VM than the one `registry.yaml` declares: the migration is
      // a format migration, so the stored generation's own set must survive it.
      parsed.groups = [{ id: 'v_row', models: [{ model: 'mock-chat' }] }]
      delete parsed.virtualModels
      await database.run('UPDATE registry_bundle SET bundle = ? WHERE singleton = 1', [JSON.stringify(parsed)])
    } finally {
      await database.close()
    }

    const result = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(result.virtualModels).toBe(1)
    const upgraded = await readRow(databasePath)
    expect((upgraded?.bundle.virtualModels as { id: string }[]).map(entry => entry.id)).toEqual(['v_row'])
  })

  it('writes nothing on a dry run and reports the plan', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)

    const result = await upgradeRegistryBundle({ dryRun: true, json: true }, config, configPath)
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(false)
    expect(result.message).toMatch(/would migrate generation 7/)

    const row = await readRow(databasePath)
    expect(row?.bundle.format).toBe(1)
  })

  it('is a no-op on a document that is already unsigned format 3', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)
    await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)

    const second = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(second.changed).toBe(false)
    expect(second.from).toBe(3)
    expect(second.message).toMatch(/already unsigned format 3/)
  })

  it('refuses a bundle newer than this build instead of downgrading it', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath, 4)

    // Re-issuing a format-4 row as format 3 would drop the fields that
    // format added, so the operator is told to upgrade the binary instead.
    await expect(upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath))
      .rejects.toThrow(/newer than this build's 3; upgrade aifudogs/)
    const row = await readRow(databasePath)
    expect(row?.bundle.format).toBe(4)
  })

  it('treats a row with no format field as the oldest format and migrates it', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)
    const database = new SqliteDatabase(databasePath)
    try {
      const row = await database.get<{ bundle: string }>(
        'SELECT bundle FROM registry_bundle WHERE singleton = 1',
      )
      const parsed = JSON.parse(row!.bundle) as Record<string, unknown>
      delete parsed.format
      await database.run('UPDATE registry_bundle SET bundle = ? WHERE singleton = 1', [JSON.stringify(parsed)])
    } finally {
      await database.close()
    }

    const result = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(result.changed).toBe(true)
    // A row that predates the format field is format 1 by definition.
    expect(result.from).toBe(1)
    expect(result.to).toBe(3)
    expect(result.generation).toBe(7)
    expect((await readRow(databasePath))?.bundle.format).toBe(3)
  })

  it('refuses a tampered row instead of re-digesting it', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)
    await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    const database = new SqliteDatabase(databasePath)
    try {
      const row = await database.get<{ bundle: string }>(
        'SELECT bundle FROM registry_bundle WHERE singleton = 1',
      )
      const parsed = JSON.parse(row!.bundle) as { models: Array<Record<string, unknown>> }
      parsed.models[0]!.latencyMs = 7
      await database.run('UPDATE registry_bundle SET bundle = ? WHERE singleton = 1', [JSON.stringify(parsed)])
    } finally {
      await database.close()
    }

    await expect(upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath))
      .rejects.toThrow(/content digest does not match/)
  })

  it('says so when no bundle is persisted', async () => {
    const { config, configPath } = deployment()
    const result = await upgradeRegistryBundle({ dryRun: false, json: true }, config, configPath)
    expect(result.ok).toBe(true)
    expect(result.changed).toBe(false)
    expect(result.message).toMatch(/no registry bundle is persisted/)
  })

  it('leaves one audit entry naming the actor and the removed signature', async () => {
    const { config, configPath } = deployment()
    const databasePath = join(config.dataDir ?? 'data', 'control.sqlite')
    await seedLegacy(databasePath)
    await upgradeRegistryBundle({ dryRun: false, json: true, actor: 'ops@example.com' }, config, configPath)

    const database = new SqliteDatabase(databasePath)
    try {
      const audit = new SqliteAdminAudit(database)
      const entries = await audit.query({ orgId: 'default' })
      const upgrade = entries.find(entry => entry.action === 'registry.bundle.upgrade')
      expect(upgrade?.actor).toBe('ops@example.com')
      expect(upgrade?.payload).toMatch(/"to":3/)
      expect(upgrade?.payload).toMatch(/"signature":"removed"/)
    } finally {
      await database.close()
    }
  })
})
