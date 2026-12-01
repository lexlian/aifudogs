// SPDX-License-Identifier: Apache-2.0
/**
 * The shared CLI resolvers.
 *
 * These pin the values the composition root and the convenience commands now
 * delegate to. The assertions compare against the exact strings/fields the
 * scattered derivations produced before the seam existed, so a default that
 * moves breaks here rather than in a deployment.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { CliConfig } from '../src/config.ts'
import { resolvePaths, consoleCredentialsOf } from '../src/config.ts'
import { controlConnectionOf, startControlPlane, DEFAULT_CONTROL_PORT } from '../src/control.ts'
import { controlDatabasePath } from '../src/reconcile.ts'

afterEach(() => { vi.unstubAllEnvs() })

const configPath = '/tmp/aifudogs-resolvers/gateway.config.yaml'

describe('resolvePaths', () => {
  it('resolves a config with no dataDir/ledger to the defaults doctor, serve, keys and reconcile read', () => {
    const paths = resolvePaths({}, configPath)
    // doctor's ledger check and serve's ledger banner both resolve this value;
    // keys' identityFile and cache's ledger ride on the same dataDir.
    expect(paths.dataDir).toBe('data')
    expect(paths.ledger).toBe('data/usage.jsonl')
    expect(resolve(paths.ledger)).toBe(resolve('data/usage.jsonl'))
    // reconcile / control / keys open this database.
    expect(paths.controlDb).toBe('data/control.sqlite')
    expect(controlDatabasePath({})).toBe(resolve(paths.controlDb))
  })

  it('lets an explicit dataDir own its ledger and control database', () => {
    const paths = resolvePaths({ dataDir: 'state' }, configPath)
    expect(paths.dataDir).toBe('state')
    expect(paths.ledger).toBe('state/usage.jsonl')
    expect(paths.controlDb).toBe('state/control.sqlite')
    expect(controlDatabasePath({ dataDir: 'state' })).toBe(resolve('state/control.sqlite'))
  })

  it('resolves the registry beside the config, not relative to the cwd', () => {
    expect(resolvePaths({}, configPath).registry).toBe(join(dirname(configPath), 'registry.yaml'))
  })

  it('resolves modelRegistry.seed beside the config and requires the file it names', () => {
    const seeded = resolvePaths({ modelRegistry: { seed: 'registry-embed.yaml' } }, configPath)
    // File references travel with the config; the default name is the one
    // absence that may fall back to the built-in mock.
    expect(seeded.registry).toBe(join(dirname(configPath), 'registry-embed.yaml'))
    expect(seeded.registryRequired).toBe(true)
    expect(resolvePaths({}, configPath).registryRequired).toBe(false)
    expect(resolvePaths({ modelRegistry: { seed: '/etc/aifudogs/registry.yaml' } }, configPath).registry)
      .toBe('/etc/aifudogs/registry.yaml')
  })

  it('reads controlPlane.database through the one config guard', () => {
    const paths = resolvePaths({ controlPlane: { database: '/srv/control.sqlite' } }, configPath)
    expect(paths.controlDb).toBe('/srv/control.sqlite')
    expect(controlDatabasePath({ controlPlane: { database: '/srv/control.sqlite' } })).toBe('/srv/control.sqlite')
  })
})

describe('controlConnectionOf', () => {
  it('equals the values startControlPlane binds for an empty config', () => {
    vi.stubEnv('AIFUDOGS_CONTROL_ADMIN_KEY', 'env-token')
    expect(controlConnectionOf({})).toEqual({
      host: '127.0.0.1',
      port: DEFAULT_CONTROL_PORT,
      org: 'default',
      admin: 'admin',
      adminToken: 'env-token',
      url: `http://127.0.0.1:${DEFAULT_CONTROL_PORT}`,
      database: resolve('data/control.sqlite'),
    })
  })

  it('binds exactly the tuple controlConnectionOf resolves', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-control-conn-'))
    try {
      const config: CliConfig = {
        dataDir: directory,
        accessPolicy: { org: 'acme' },
        controlPlane: { adminToken: 'test-token' },
      }
      const running = await startControlPlane({
        config,
        configPath: join(directory, 'gateway.config.yaml'),
        port: 0,
      })
      try {
        const boundPort = Number(new URL(running.base).port)
        const conn = controlConnectionOf(config, { port: boundPort })
        expect(running.base).toBe(conn.url)
        expect(running.orgId).toBe(conn.org)
        expect(running.adminToken).toBe(conn.adminToken)
        expect(running.databasePath).toBe(conn.database)
      } finally {
        await running.dispose()
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  }, 30_000)

  it('resolves a non-default listener, token and org identically for every consumer', () => {
    const config: CliConfig = {
      dataDir: 'state',
      accessPolicy: { org: 'acme' },
      controlPlane: {
        host: 'control.example.test',
        port: 9443,
        admin: 'ops',
        adminToken: 'configured-token',
        database: 'state/control.db',
      },
    }
    // org, keys, control, reconcile and serve all read this one tuple.
    expect(controlConnectionOf(config)).toEqual({
      host: 'control.example.test',
      port: 9443,
      org: 'acme',
      admin: 'ops',
      adminToken: 'configured-token',
      url: 'http://control.example.test:9443',
      database: resolve('state/control.db'),
    })
  })

  it('lets command-line overrides win without changing the config defaults', () => {
    const config: CliConfig = {
      accessPolicy: { org: 'cfg-org' },
      controlPlane: { host: 'cfg', port: 1000, adminToken: 'cfg-token' },
    }
    expect(controlConnectionOf(config, {
      host: 'flag',
      port: 2000,
      org: 'flag-org',
      admin: 'flag-admin',
      adminToken: 'flag-token',
      url: 'http://explicit:3000',
    })).toEqual({
      host: 'flag',
      port: 2000,
      org: 'flag-org',
      admin: 'flag-admin',
      adminToken: 'flag-token',
      url: 'http://explicit:3000',
      database: resolve('data/control.sqlite'),
    })
  })
})

describe('consoleCredentialsOf', () => {
  it('resolves the same key for doctor and serve when consoleKey is configured', () => {
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', 'env-key')
    expect(consoleCredentialsOf({ consoleKey: 'console-key' }).key).toBe('console-key')
  })

  it('resolves the same key for doctor and serve with only AIFUDOGS_ADMIN_KEY', () => {
    vi.stubEnv('AIFUDOGS_ADMIN_KEY', 'env-key')
    expect(consoleCredentialsOf({}).key).toBe('env-key')
  })

  it('exposes a running control plane token for the console login without changing the status key', () => {
    expect(consoleCredentialsOf({ consoleKey: 'console-key' }, { adminToken: 'generated' })).toEqual({
      key: 'console-key',
      token: 'generated',
    })
  })
})
