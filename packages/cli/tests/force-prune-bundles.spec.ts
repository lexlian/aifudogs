// SPDX-License-Identifier: Apache-2.0
/**
 * `serve --force-prune-bundles` — the startup override for a validated bundle
 * version stranded outside `keepVersions`.
 *
 * Without the flag the dev auto-sign publish refuses with `retention_conflict`.
 * With it the stranded row is discarded before the publish, and the gateway
 * starts. The audit trail names the operator action.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import type { CliConfig } from '../src/config.ts'
import { startControlPlane } from '../src/control.ts'

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-force-prune-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function configFor(directory: string): CliConfig {
  return {
    deployEnv: 'dev',
    host: '127.0.0.1',
    dataDir: directory,
    gatewayBundle: { keepVersions: 2 },
    controlPlane: { host: '127.0.0.1', port: 0, org: 'dev', adminToken: 'force-prune-token' },
  } as unknown as CliConfig
}

/** Three versions under a cap of two, with the oldest one validated. */
async function seedStrandedVersion(directory: string): Promise<void> {
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  await ControlPlaneStore.migrate(database)
  const store = new ControlPlaneStore(database, { keepVersions: 2 })
  for (let version = 1; version <= 3; version += 1) {
    await store.createBundleVersion({ orgId: 'dev' }, {
      formatVersion: 1,
      generation: `sha256:v${version}`,
      document: { label: `v${version}` },
      sectionDigests: {},
      artifactDependencies: [],
      signature: `ed25519:v${version}`,
      kid: 'dev',
    } as never)
  }
  await store.setBundleValidation({ orgId: 'dev' }, 1, { ok: true, diagnostics: [] })
  await database.close()
}

describe('serve --force-prune-bundles', () => {
  it('starts past a stranded validated version that otherwise refuses the publish', async () => {
    vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', undefined)
    vi.stubEnv('AIFUDOGS_CONTROL_SIGNING_SECRET', undefined)
    const directory = await workspace()
    const config = configFor(directory)
    const configPath = join(directory, 'gateway.config.yaml')

    await seedStrandedVersion(directory)
    await expect(startControlPlane({ config, configPath, org: 'dev' })).rejects.toThrow(/retention_conflict/)

    const running = await startControlPlane({ config, configPath, org: 'dev', forcePruneBundles: true })
    cleanup.push(() => running.dispose())

    const database = new SqliteDatabase(join(directory, 'control.sqlite'))
    const versions = (await database.all<{ readonly version: number | string }>(
      'SELECT version FROM gateway_bundle_version WHERE org_id = ? ORDER BY version', ['dev'],
    )).map(row => Number(row.version))
    const audit = await database.all<{ readonly action: string; readonly actor: string; readonly payload: string }>(
      "SELECT action, actor, payload FROM admin_audit WHERE org_id = ? AND action = 'config.bundle-prune'", ['dev'],
    )
    await database.close()

    // v1 (the validated row) is discarded by the flag, then the dev auto-sign
    // publishes v4 and the ordinary cap prunes the now-outside v2 draft.
    expect(versions).toEqual([3, 4])
    expect(audit).toHaveLength(1)
    expect(audit[0]!.actor).toBe('serve --force-prune-bundles')
    expect(JSON.parse(audit[0]!.payload)).toMatchObject({ versions: [1], force: true })
  })
})
