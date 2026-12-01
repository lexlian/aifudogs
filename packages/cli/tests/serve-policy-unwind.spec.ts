// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { StartupError } from '../src/diagnostics.ts'
import { bundleStartupNext, startGateway } from '../src/serve.ts'
import type { StartOptions } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'

/**
 * Startup unwinding.
 *
 * A failure after a background loop starts must stop that loop before the error
 * escapes: `startGateway()` throws instead of returning a handle whose
 * `dispose()` could do it. The one distribution loop is the gateway config
 * bundle; the per-artifact policy and registry loops are retired with the HMAC
 * trust domain, so the fake below covers the only one left.
 */
const bundleDistribution = vi.hoisted(() => ({ starts: 0, stops: 0, failStart: false }))

vi.mock('@aifudogs/gateway-distribution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aifudogs/gateway-distribution')>()
  class FakeRemoteGatewayConfigBundle {
    async start(): Promise<void> {
      bundleDistribution.starts += 1
      // No generation is installed: the composition root's post-start policy
      // check then refuses startup, exercising the unwind of this loop.
      if (bundleDistribution.failStart) throw new Error('no verified bundle available')
    }
    async stop(): Promise<void> {
      bundleDistribution.stops += 1
    }
    status(): unknown {
      return {
        appliedVersion: undefined,
        generation: undefined,
        installedSections: undefined,
        pendingSections: [],
        degradations: [],
        sectionErrors: {},
        lastRejection: undefined,
        lastVerifiedAt: undefined,
      }
    }
  }
  return {
    ...actual,
    RemoteGatewayConfigBundle: FakeRemoteGatewayConfigBundle as unknown as typeof actual.RemoteGatewayConfigBundle,
  }
})

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** Run a start that must fail, returning the failure. */
async function failure(options: StartOptions): Promise<unknown> {
  return startGateway(options).then(
    () => undefined,
    (error: unknown) => error,
  )
}

/** A signed public key, as the operator would pin it on the data plane. */
function publicKeyPem(): string {
  return generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
}

/** A loopback data plane whose only config channel is a signed bundle. */
function bundleConfig(directory: string, overrides: Record<string, unknown> = {}): CliConfig {
  const gatewayBundle = {
    url: 'http://127.0.0.1:1/admin/gateway-bundle/stream',
    token: 'bundle-token',
    cachePath: join(directory, 'gateway-config.bundle.json'),
  }
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [{ key: 'sk-gw-bundle-test', tenant: 'test', principalId: 'test' }],
    pricing: { catalog: { enabled: false } },
    // `bootstrap.instanceId` feeds the installer's ACK. The config loader maps
    // the bootstrap block onto this field; a hand-built config states it here.
    instanceId: 'test-instance',
    controlPlane: {
      config: {
        kid: 'test-kid',
        publicKeys: { 'test-kid': publicKeyPem() },
      },
    },
    gatewayBundle: gatewayBundle as NonNullable<CliConfig['gatewayBundle']>,
    ...overrides,
  }
}

describe('a failed startup after the gateway bundle loop started', () => {
  it('stops the bundle stream before throwing the post-install policy diagnosis', async () => {
    bundleDistribution.starts = 0
    bundleDistribution.stops = 0
    bundleDistribution.failStart = false
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-bundle-unwind-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const error = await failure({
      config: bundleConfig(directory),
      configPath: join(directory, 'gateway.config.yaml'),
    })

    expect(error).toBeInstanceOf(StartupError)
    expect((error as StartupError).diagnostic.stage).toBe('policy')
    expect(bundleDistribution.starts).toBe(1)
    expect(bundleDistribution.stops).toBe(1)
  }, 20_000)

  it('reports a cold start with neither cache nor control plane as a named config failure', async () => {
    bundleDistribution.starts = 0
    bundleDistribution.stops = 0
    bundleDistribution.failStart = true
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-bundle-cold-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const error = await failure({
      config: bundleConfig(directory),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    bundleDistribution.failStart = false

    expect(error).toBeInstanceOf(StartupError)
    expect((error as StartupError).diagnostic.stage).toBe('config')
    expect((error as StartupError).diagnostic.cause).toMatch(/no verified gateway config bundle/)
    expect(bundleDistribution.starts).toBe(1)
    expect(bundleDistribution.stops).toBe(1)
  }, 20_000)

  it('names a full version, not the credential, when the refusal is an unchanged section', () => {
    expect(bundleStartupNext({ code: 'unchanged-without-baseline' })).toMatch(/carries the section in full/)
    // Every other refusal is still about the channel, so the credential
    // checks stay the answer there.
    expect(bundleStartupNext({ code: 'tampered' })).toMatch(/gatewayBundle\.url/)
    expect(bundleStartupNext(undefined)).toMatch(/seed the LKG cache/)
  })

  it('removes the catalog refresh listener before a later failure escapes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-catalog-unwind-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const before = process.listeners('SIGHUP')
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: undefined,
      pricing: { catalog: { refresh: 'manual' } },
    }
    try {
      const error = await failure({
        config,
        configPath: join(directory, 'gateway.config.yaml'),
      })
      expect(error).toBeInstanceOf(StartupError)
      expect((error as StartupError).diagnostic.stage).toBe('identity')
      expect(process.listenerCount('SIGHUP')).toBe(before.length)
    } finally {
      // A leaked handler must not follow the suite into the next case.
      for (const listener of process.listeners('SIGHUP')) {
        if (!before.includes(listener)) process.off('SIGHUP', listener)
      }
    }
  }, 20_000)
})

describe('the bundle bootstrap facts', () => {
  it('refuses a missing controlPlane.config.publicKeys with a named diagnostic', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-bundle-pin-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const error = await failure({
      config: bundleConfig(directory, { controlPlane: {} }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    expect(error).toBeInstanceOf(StartupError)
    expect((error as StartupError).diagnostic.stage).toBe('config')
    expect((error as StartupError).diagnostic.cause).toBe('controlPlane.config.publicKeys is empty')
    expect((error as StartupError).diagnostic.next).toContain('controlPlane.config.publicKeys')
  }, 20_000)

  it('refuses a missing bootstrap.instanceId with the ACK replacement named', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-bundle-instance-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const error = await failure({
      config: bundleConfig(directory, { instanceId: undefined }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    expect(error).toBeInstanceOf(StartupError)
    expect((error as StartupError).diagnostic.stage).toBe('config')
    expect((error as StartupError).diagnostic.cause).toBe('bootstrap.instanceId is not configured')
    expect((error as StartupError).diagnostic.next).toContain('bootstrap.instanceId')
  }, 20_000)

  it('refuses the retired policy stream before any loop starts', async () => {
    bundleDistribution.starts = 0
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-legacy-policy-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const error = await failure({
      config: bundleConfig(directory, {
        policy: { signerSecret: 'policy-secret', remote: { url: 'http://127.0.0.1:1', token: 't' } },
      }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    expect(error).toBeInstanceOf(StartupError)
    expect((error as StartupError).diagnostic.stage).toBe('config')
    expect((error as StartupError).diagnostic.cause).toMatch(/policy\.remote is no longer part/)
    expect(bundleDistribution.starts).toBe(0)
  }, 20_000)

  it('refuses a retired budget signing secret and the registry stream', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-legacy-budget-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    // Budget snapshots are unsigned: the stale secret names no channel, and a
    // retired key is a startup failure rather than a silent ignore (AP8).
    const budgets = await failure({
      config: bundleConfig(directory, { budgets: { enabled: false, signerSecret: 's' } }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    expect((budgets as StartupError).diagnostic.cause).toMatch(/budgets\.signerSecret is no longer part/)

    const registry = await failure({
      config: bundleConfig(directory, {
        registryRemote: { url: 'http://127.0.0.1:1', token: 't', publicKey: 'k.pem', kid: 'k1' },
      }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    expect((registry as StartupError).diagnostic.cause).toMatch(/registryRemote is no longer part/)
  }, 20_000)
})
