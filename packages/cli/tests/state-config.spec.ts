// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../src/serve.ts'
import type { StartOptions } from '../src/serve.ts'
import { StartupError } from '../src/diagnostics.ts'
import { redactConfig } from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'

/**
 * The shared state service's startup contract (D61).
 *
 * A deployment that names a Redis but cannot use it must fail loudly: a data
 * plane that silently falls back to per-instance memory behind a balancer lets
 * each instance spend the whole budget.
 */

beforeAll(async () => {
  await initI18n('en')
})

/** The minimum a gateway needs to reach the state check. */
function config(state: CliConfig['state'], directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    apiKeys: [{ key: 'sk-gw-state-test', tenant: 'acme', principalId: 'developer', roles: ['admin'] }],
    ...(state === undefined ? {} : { state }),
  }
}

/** Start a gateway and return the startup failure it produced. */
async function failure(options: StartOptions): Promise<StartupError> {
  try {
    const gateway = await startGateway(options)
    await gateway.dispose()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the gateway started; a startup failure was expected')
}

describe('the shared state service', () => {
  it('fails with a config diagnosis when the redis section names no url', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-state-'))
    try {
      const error = await failure({
        config: config({ redis: {} }, directory),
        configPath: join(directory, 'gateway.config.yaml'),
      })
      expect(error.diagnostic.stage).toBe('config')
      expect(error.message).toMatch(/url/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 20_000)

  it('redacts a credential inside the Redis URL, and keeps the host', () => {
    const redacted = redactConfig({
      dataDir: '.',
      state: { redis: { url: 'redis://:hunter2@cache:6379' } },
    })
    expect(redacted.state?.redis?.url).toBe('redis://[redacted]@cache:6379')
    // A URL without a credential is left alone: the host is what support needs.
    expect(redactConfig({ state: { redis: { url: 'redis://cache:6379' } } }).state?.redis?.url)
      .toBe('redis://cache:6379')
  })

  it('fails with a state diagnosis when Redis is unreachable, instead of running alone', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-state-'))
    try {
      const error = await failure({
        // Port 1 refuses immediately, so the bounded retry strategy settles fast.
        config: config({ redis: { url: 'redis://127.0.0.1:1' } }, directory),
        configPath: join(directory, 'gateway.config.yaml'),
      })
      expect(error.diagnostic.stage).toBe('state')
      expect(error.message).toMatch(/unreachable/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)
})
