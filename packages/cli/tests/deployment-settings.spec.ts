// SPDX-License-Identifier: Apache-2.0
/**
 * Settings refresh: the control plane's `/admin/api/admin/settings` route
 * reports the deployment version and a resolved control-database path.
 *
 * The shipped config omits `controlPlane.database`; the console used to show
 * `—` because the route returned the config verbatim. The composition root now
 * resolves the same absolute path the CLI opens at startup, without asking the
 * operator to duplicate a redundant key. Redaction must survive the override.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { CliConfig } from '../src/config.ts'
import { startControlPlane } from '../src/control.ts'
import type { RunningControlPlane } from '../src/control.ts'

beforeAll(async () => {
  await initI18n('en')
})

const ADMIN_TOKEN = 'settings-admin-token'
const cleanup: Array<() => Promise<void>> = []

beforeEach(() => {
  // An inherited environment would change the token and signing secret under
  // test; pin them so the plane starts deterministically on an ephemeral port.
  vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', undefined)
  vi.stubEnv('AIFUDOGS_CONTROL_SIGNING_SECRET', 'settings-test-signing-secret')
  vi.stubEnv('AIFUDOGS_SCIM_TOKEN', undefined)
  vi.stubEnv('AIFUDOGS_CONSOLE_DIR', undefined)
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-settings-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

interface SettingsBody {
  readonly deployEnv?: string
  readonly version?: string
  readonly controlPlane: {
    readonly org?: string
    readonly database?: string
    readonly adminToken?: string
  }
}

function configFor(directory: string, version: string | undefined, withDatabase: boolean, deployEnv?: string): CliConfig {
  const controlPlane: Record<string, unknown> = {
    host: '127.0.0.1',
    port: 0,
    org: 'dev',
    adminToken: ADMIN_TOKEN,
  }
  if (withDatabase) controlPlane.database = join(directory, 'explicit.sqlite')
  return {
    ...(deployEnv === undefined ? {} : { deployEnv }),
    ...(version === undefined ? {} : { version }),
    host: '127.0.0.1',
    dataDir: directory,
    controlPlane,
  } as unknown as CliConfig
}

async function startAndRead(
  directory: string,
  version: string | undefined,
  withDatabase = false,
): Promise<{ body: SettingsBody; running: RunningControlPlane }> {
  const config = configFor(directory, version, withDatabase)
  const running = await startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') })
  cleanup.push(() => running.dispose())
  const response = await fetch(`${running.base}/admin/api/admin/settings`, {
    headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
  })
  expect(response.status).toBe(200)
  return { body: await response.json() as SettingsBody, running }
}

describe('the deployment-settings payload', () => {
  it('reports the configured version and a resolved control database path', async () => {
    const directory = await workspace()
    const { body, running } = await startAndRead(directory, 'release-9')

    expect(body.deployEnv).toBe('prod')
    expect(body.version).toBe('release-9')
    // No `controlPlane.database` in the config: the route still resolves the
    // default `<dataDir>/control.sqlite` to the absolute path the CLI opened.
    expect(body.controlPlane.database).toBe(running.databasePath)
    expect(body.controlPlane.database).toBeTruthy()
    expect(isAbsolute(body.controlPlane.database!)).toBe(true)
    expect(body.controlPlane.database).toMatch(/control\.sqlite$/)

    // Redaction survives the override: the admin token is still masked and the
    // rest of the control-plane section is preserved.
    expect(body.controlPlane.org).toBe('dev')
    expect(body.controlPlane.adminToken).toBe('[redacted]')
  })

  it('reports an explicit deployEnv so the console can colour the indicator', async () => {
    const directory = await workspace()
    const config = configFor(directory, undefined, false, 'dev')
    const running = await startControlPlane({ config, configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => running.dispose())
    const response = await fetch(`${running.base}/admin/api/admin/settings`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(response.status).toBe(200)
    expect((await response.json() as SettingsBody).deployEnv).toBe('dev')
  })

  it('keeps an explicitly configured database path', async () => {
    const directory = await workspace()
    const explicit = join(directory, 'explicit.sqlite')
    const { body, running } = await startAndRead(directory, 'release-9', true)

    expect(body.controlPlane.database).toBe(explicit)
    expect(body.controlPlane.database).toBe(running.databasePath)
  })

  it('reports no version when the config does not set one', async () => {
    // No fallback is applied in the settings route: a config without `version`
    // yields an undefined field. The shipped config sets `version: 0.0.1`.
    const directory = await workspace()
    const { body } = await startAndRead(directory, undefined)

    expect(body.version).toBeUndefined()
  })
})
