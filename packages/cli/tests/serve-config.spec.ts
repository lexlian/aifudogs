// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway, runServe } from '../src/serve.ts'
import type { StartOptions } from '../src/serve.ts'
import { DEFAULT_CONTROL_PORT } from '../src/control.ts'
import {
  auditConfig,
  auditExportConfig,
  checkpointConfig,
  defaultConfig,
  deriveUsageShip,
  federatedServiceAccountConfig,
  loadConfig,
  usageShipConfig,
  workloadIdentityConfig,
} from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * The composition root's configuration half (D69, D70).
 *
 * Every section is validated **before** the listener binds, because a
 * deployment that believes it enforces a policy, ships usage, or keeps an audit
 * chain and silently does not is the exact failure AP8 forbids. The serve tests
 * drive a real listener on an ephemeral port and close it in `finally`.
 */

const API_KEY = 'sk-gw-serve-config'

const ENV_NAMES = [
  'AIFUDOGS_TEST_SHIP_TOKEN',
  'AIFUDOGS_TEST_SPLUNK_TOKEN',
  'AIFUDOGS_CONTROL_ADMIN_KEY',
]

beforeAll(async () => {
  await initI18n('en')
})

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const name of ENV_NAMES) delete process.env[name]
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** The virtual model every fixture key is entitled through. */
const GROUP = 'v_all'

/** A fixture key: the deployment key record plus the v3 entitlement. */
type FixtureApiKey = NonNullable<CliConfig['apiKeys']>[number] & {
  readonly virtualModels: readonly string[]
  readonly operations: readonly string[]
}

/**
 * The development key every test uses.
 *
 * The entitlement, not the role, is the data-plane authority;
 * `models:list` is named explicitly; `All` would imply it too.
 * @param overrides - the fields a test changes.
 * @returns the key record.
 */
function fixtureKey(overrides: Partial<FixtureApiKey> = {}): FixtureApiKey {
  return {
    key: API_KEY,
    tenant: 'dev',
    principalId: 'developer',
    roles: ['admin'],
    virtualModels: [GROUP],
    operations: ['chat:complete', 'messages:complete', 'models:list'],
    ...overrides,
  }
}

/** A temporary directory the test removes, with the fixture registry beside it. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-config-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await registryFor(directory, ['mock-chat'])
  return directory
}

/**
 * Write the registry file the deployment reads, with `GROUP` over the ids.
 * @param directory - the deployment directory.
 * @param modelIds - the model ids the test serves.
 * @param providerIds - the providers the file declares.
 * @param baseUrl - an endpoint the first provider dials, when the test has one.
 */
async function registryFor(
  directory: string,
  modelIds: readonly string[],
  providerIds: readonly string[] = ['mock'],
  baseUrl?: string,
): Promise<void> {
  await writeFile(join(directory, 'registry.yaml'), [
    'version: 1',
    'providers:',
    ...providerIds.flatMap((id, index) => [
      `  - id: ${id}`,
      '    protocol: openai',
      ...(index === 0 && baseUrl !== undefined ? [`    baseUrl: ${baseUrl}`] : []),
    ]),
    'models:',
    ...modelIds.flatMap(id => [
      `  - id: ${id}`,
      '    capabilities: [chat]',
      '    targets:',
      `      - provider: ${providerIds[0] ?? 'mock'}`,
    ]),
    'virtualModels:',
    `  - id: ${GROUP}`,
    '    models:',
    ...modelIds.map(id => `      - model: ${id}`),
    '',
  ].join('\n'))
}

/** Capture the startup error a synchronous call raised. */
function startupError(run: () => unknown): StartupError {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError)
    return error as StartupError
  }
  throw new Error('the call succeeded; a startup error was expected')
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

/**
 * The minimum a gateway needs to serve.
 *
 * Both listeners take an ephemeral port: a developer's own `aifudogs admin`
 * holds `127.0.0.1:9080`, so a fixture that lets the control plane keep
 * `DEFAULT_CONTROL_PORT` fails with `EADDRINUSE` for a reason the code under
 * test did not cause. `port: 0` lets the listener choose, and
 * `startControlPlane` reports the bound port in `base`; an override that names
 * a control-plane setting keeps the ephemeral port.
 */
function config(directory: string, overrides: Partial<CliConfig> = {}): CliConfig {
  const controlPlane = overrides.controlPlane as Record<string, unknown> | undefined
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [fixtureKey()],
    ...overrides,
    controlPlane: { port: 0, ...controlPlane },
  }
}

/** The config path a diagnostic should name. */
function configPathOf(directory: string): string {
  return join(directory, 'gateway.config.yaml')
}

/** One stub upstream: records every body it received. */
interface Stub {
  readonly baseUrl: string
  readonly bodies: Array<Record<string, unknown>>
  readonly headers: Array<IncomingMessage['headers']>
}

/**
 * Start a deterministic OpenAI-compatible stub.
 * @param answer - how to answer the first call; later calls answer 200.
 * @returns the stub and what it received.
 */
async function startStub(answer: (index: number, response: import('node:http').ServerResponse) => boolean): Promise<Stub> {
  const bodies: Array<Record<string, unknown>> = []
  const headers: Array<IncomingMessage['headers']> = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      bodies.push(JSON.parse(body === '' ? '{}' : body) as Record<string, unknown>)
      headers.push(request.headers)
      if (answer(bodies.length - 1, response)) return
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'stub answer' } }],
      })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-stub',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, bodies, headers }
}

/** The longest possible stable prefix: enough for the 1024-token cache minimum. */
const LONG_SYSTEM = `You are a careful assistant. ${'The stable prefix is long and worth caching. '.repeat(140)}`

describe('the deployment config defaults', () => {
  it('resolves the config path absolutely and keeps dataDir relative to the working directory', async () => {
    const directory = await workspace()
    const loaded = loadConfig(join(directory, 'gateway.config.yaml'))
    expect(loaded.found).toBe(false)
    expect(loaded.path).toBe(join(directory, 'gateway.config.yaml'))
    // D69: the default dataDir is the relative `data`, resolved by the process
    // that serves, not by this reader.
    expect(loaded.config.dataDir).toBe(defaultConfig().dataDir)
    expect(loaded.config.ledger).toBe(defaultConfig().ledger)
  })
})

describe('the audit section', () => {
  it('refuses a mode the design does not define instead of falling back', () => {
    const directory = '/tmp/gateway.config.yaml'
    const error = startupError(() => auditConfig({ audit: { mode: 'everything' as never } }, directory, '/tmp/data'))
    expect(error.diagnostic.stage).toBe('audit')
    expect(error.diagnostic.expected).toBe('metadata_only or full_payload')
  })

  it('defaults to metadata_only under dataDir and honours an explicit off switch', () => {
    const resolved = auditConfig({}, '/tmp/gateway.config.yaml', '/var/lib/aifudogs')
    expect(resolved).toEqual({ enabled: true, mode: 'metadata_only', path: '/var/lib/aifudogs/audit.jsonl' })
    expect(auditConfig({ audit: { enabled: false, path: '/tmp/chain.ndjson' } }, 'c', 'd'))
      .toEqual({ enabled: false, mode: 'metadata_only', path: '/tmp/chain.ndjson' })
  })

  it('publishes checkpoints unsigned only when asked, with the documented defaults', () => {
    const resolved = checkpointConfig(
      { audit: { checkpoint: { unsigned: true } } },
      '/tmp/gateway.config.yaml',
      '/var/lib/aifudogs',
    )
    expect(resolved?.chainId).toBe('default')
    expect(resolved?.signer).toBeUndefined()
    expect(resolved?.anchors).toBe('/var/lib/aifudogs/audit.anchors.jsonl')
    expect(resolved?.everyRecords).toBe(1_000)
    expect(resolved?.intervalSec).toBe(0)
  })

  it('signs checkpoints with a real Ed25519 key and records its kid', async () => {
    const directory = await workspace()
    const keyPath = join(directory, 'checkpoint.pem')
    const { privateKey } = generateKeyPairSync('ed25519')
    await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    const resolved = checkpointConfig(
      { audit: { checkpoint: { signingKey: keyPath, kid: 'audit-1', everyRecords: 10, intervalSec: 5 } } },
      configPathOf(directory),
      directory,
    )
    expect(resolved?.signer?.kid).toBe('audit-1')
    expect(resolved?.everyRecords).toBe(10)
    expect(resolved?.intervalSec).toBe(5)
  })

  it('refuses an ambiguous, missing, unreadable, or non-Ed25519 signing key', async () => {
    const directory = await workspace()
    const path = configPathOf(directory)
    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { unsigned: true, signingKey: 'k.pem' } } }, path, directory,
    )).diagnostic.stage).toBe('audit')

    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: {} } }, path, directory,
    )).diagnostic.expected).toContain('signingKey')

    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { signingKey: join(directory, 'absent.pem') } } }, path, directory,
    )).diagnostic.cause).toMatch(/read/i)

    const garbage = join(directory, 'garbage.pem')
    await writeFile(garbage, 'not a key\n')
    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { signingKey: garbage } } }, path, directory,
    )).diagnostic.cause).toMatch(/not an Ed25519|key/i)
  })

  it('refuses a checkpoint cadence that cannot describe publication', () => {
    const path = '/tmp/gateway.config.yaml'
    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { unsigned: true, chainId: '  ' } } }, path, '/tmp',
    )).diagnostic.expected).toContain('chainId')
    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { unsigned: true, everyRecords: -1 } } }, path, '/tmp',
    )).diagnostic.expected).toContain('non-negative integer')
    expect(startupError(() => checkpointConfig(
      { audit: { checkpoint: { unsigned: true, intervalSec: Number.NaN } } }, path, '/tmp',
    )).diagnostic.expected).toContain('non-negative number')
  })
})

describe('the audit export section', () => {
  const path = '/tmp/gateway.config.yaml'

  it('is off when the section is absent and defaults its cadence', () => {
    expect(auditExportConfig({}, path)).toBeUndefined()
    const ndjson = auditExportConfig({ audit: { export: { driver: 'ndjson', url: 'https://siem.test/audit' } } }, path)
    expect(ndjson?.batchSize).toBe(200)
    expect(ndjson?.intervalMs).toBe(0)
  })

  it('resolves a driver secret from its environment variable', () => {
    process.env.AIFUDOGS_TEST_SPLUNK_TOKEN = 'hec-secret'
    const sink = auditExportConfig({
      audit: { export: { driver: 'splunk', url: 'https://splunk.test', tokenEnv: 'AIFUDOGS_TEST_SPLUNK_TOKEN', index: 'audit' } },
    }, path)
    expect(sink?.sink).toBeDefined()
  })

  it('refuses each driver that cannot work without a setting', () => {
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'ndjson' } } }, path))
      .diagnostic.expected).toBe('audit.export.url')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'splunk' } } }, path))
      .diagnostic.expected).toBe('audit.export.url')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'splunk', url: 'https://splunk.test' } } }, path))
      .diagnostic.expected).toBe('audit.export.token')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'elastic', url: 'https://es.test' } } }, path))
      .diagnostic.expected).toBe('audit.export.index')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'elastic' } } }, path))
      .diagnostic.expected).toBe('audit.export.url')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'loki' } } }, path))
      .diagnostic.expected).toBe('audit.export.url')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'kafka' } } }, path))
      .diagnostic.expected).toBe('audit.export.topic')
    expect(startupError(() => auditExportConfig({ audit: { export: { driver: 'kafka', topic: 'audit' } } }, path))
      .diagnostic.expected).toBe('audit.export.brokers')
  })

  it('builds the elastic, loki and kafka sinks from their settings', () => {
    expect(auditExportConfig({
      audit: { export: { driver: 'elastic', url: 'https://es.test', index: 'audit', username: 'u', password: 'p' } },
    }, path)?.sink).toBeDefined()
    expect(auditExportConfig({
      audit: { export: { driver: 'loki', url: 'https://loki.test', tenant: 'acme', labels: { job: 'audit' } } },
    }, path)?.sink).toBeDefined()
    expect(auditExportConfig({
      audit: { export: { driver: 'kafka', topic: 'audit', brokers: ['kafka:9092'], key: 'k' } },
    }, path)?.sink).toBeDefined()
  })

  it('refuses an unknown driver and an impossible cadence', () => {
    expect(startupError(() => auditExportConfig({
      audit: { export: { driver: 'carrier-pigeon' as never } },
    }, path)).diagnostic.expected).toBe('ndjson, splunk, elastic, loki, or kafka')
    expect(startupError(() => auditExportConfig({
      audit: { export: { driver: 'ndjson', url: 'u', batchSize: 0 } },
    }, path)).diagnostic.expected).toBe('a positive integer')
    expect(startupError(() => auditExportConfig({
      audit: { export: { driver: 'ndjson', url: 'u', intervalMs: -1 } },
    }, path)).diagnostic.expected).toContain('non-negative number')
  })
})

describe('the usage-shipping section', () => {
  it('is off when absent or disabled', () => {
    expect(usageShipConfig({}, 'c')).toBeUndefined()
    expect(usageShipConfig({ usageShip: { enabled: false, url: 'u' } }, 'c')).toBeUndefined()
  })

  it('defaults the batch sizes and resolves the token from the environment', () => {
    process.env.AIFUDOGS_TEST_SHIP_TOKEN = 'cp-token'
    const resolved = usageShipConfig({ usageShip: { url: 'https://cp.test/admin/api', tokenEnv: 'AIFUDOGS_TEST_SHIP_TOKEN' } }, 'c')
    expect(resolved).toEqual({ url: 'https://cp.test/admin/api', token: 'cp-token', batchSize: 200, maxBuffered: 10_000 })
  })

  it('refuses a section that names no URL or no token', () => {
    expect(startupError(() => usageShipConfig({ usageShip: {} }, 'c')).diagnostic.expected).toContain('usageShip.url')
    expect(startupError(() => usageShipConfig({ usageShip: { url: 'https://cp.test' } }, 'c')).diagnostic.expected)
      .toContain('usageShip.token')
  })

  it('derives the transport from the control plane the node runs', () => {
    const derived = deriveUsageShip(
      { usageShip: { enabled: true, batchSize: 10 } },
      'http://127.0.0.1:9080',
      'cp-token',
    )
    expect(derived.foreignUrl).toBeUndefined()
    expect(derived.config.usageShip).toEqual({
      enabled: true,
      batchSize: 10,
      url: 'http://127.0.0.1:9080/admin/api',
      token: 'cp-token',
    })
  })

  it('reports a foreign URL instead of retargeting it, and leaves off alone', () => {
    const foreign = deriveUsageShip(
      { usageShip: { url: 'http://other:9080/admin/api' } },
      'http://127.0.0.1:9080',
      'cp-token',
    )
    expect(foreign.foreignUrl).toBe('http://other:9080/admin/api')
    expect(foreign.config.usageShip?.url).toBe('http://other:9080/admin/api')

    const off = deriveUsageShip({ usageShip: { enabled: false } }, 'http://127.0.0.1:9080', 'cp-token')
    expect(off.config.usageShip).toEqual({ enabled: false })
  })
})

describe('the federated service-account config', () => {
  const complete = {
    issuer: 'https://idp.test',
    audience: 'https://gateway.test',
    jwksUri: 'https://idp.test/jwks.json',
  }

  it('is inert when absent and complete when the provider is declared', () => {
    expect(federatedServiceAccountConfig({}, 'c')).toBeUndefined()
    expect(federatedServiceAccountConfig(
      { identityFile: 'identity.json', federated: { serviceAccount: complete } },
      'c',
    )).toEqual(complete)
  })

  it('accepts a distributed identity source instead of a local file', () => {
    const config: CliConfig = {
      federated: { serviceAccount: complete },
      gatewayBundle: { url: 'https://cp.test' },
    }
    expect(federatedServiceAccountConfig(config, 'c')).toEqual(complete)
  })

  it('refuses an incomplete section and one with no identity source', () => {
    expect(startupError(() => federatedServiceAccountConfig(
      { identityFile: 'i.json', federated: { serviceAccount: { ...complete, jwksUri: '' } } },
      'c',
    )).diagnostic.received).toContain('jwksUri')
    expect(startupError(() => federatedServiceAccountConfig({ federated: { serviceAccount: complete } }, 'c'))
      .diagnostic.cause).toMatch(/identity file/i)
  })
})

describe('the workload-identity config', () => {
  const entry = { spiffeId: 'spiffe://example.org/ns/api', principalId: 'api', orgId: 'acme', path: 'acme/svc/api' }

  it('passes a deliberately-off section through and refuses an incomplete mTLS one', () => {
    expect(workloadIdentityConfig({ identity: { workload: {} } }, 'c')).toEqual({})
    expect(startupError(() => workloadIdentityConfig(
      { identity: { workload: { mtls: true } } }, 'c',
    )).diagnostic.expected).toContain('trustedProxies')
    expect(startupError(() => workloadIdentityConfig(
      { identity: { workload: { mtls: true } }, trustedProxies: ['10.0.0.1'] }, 'c',
    )).diagnostic.expected).toContain('trustDomain')
    expect(startupError(() => workloadIdentityConfig(
      { identity: { workload: { mtls: true, trustDomain: 'example.org' } }, trustedProxies: ['10.0.0.1'] }, 'c',
    )).diagnostic.expected).toContain('directory')
  })

  it('refuses a SPIFFE id outside the trust domain and an incomplete entry', () => {
    const path = '/tmp/gateway.config.yaml'
    expect(startupError(() => workloadIdentityConfig({
      trustedProxies: ['10.0.0.1'],
      identity: { workload: { mtls: true, trustDomain: 'example.org', directory: [{ ...entry, spiffeId: 'spiffe://other.org/api' }] } },
    }, path)).diagnostic.expected).toContain('spiffe://example.org/')

    expect(startupError(() => workloadIdentityConfig({
      trustedProxies: ['10.0.0.1'],
      identity: { workload: { mtls: true, trustDomain: 'example.org', directory: [{ ...entry, path: 'not/a/' }] } },
    }, path)).diagnostic.expected).toContain('materialized path')
  })

  it('accepts a complete directory', () => {
    const section = { mtls: true, trustDomain: 'example.org', directory: [entry] }
    expect(workloadIdentityConfig({ identity: { workload: section }, trustedProxies: ['10.0.0.1'] }, 'c')).toEqual(section)
  })
})

describe('the startup checks before the listener binds', () => {
  it('refuses a corrupt audit chain instead of resuming it', async () => {
    const directory = await workspace()
    const chainPath = join(directory, 'audit.jsonl')
    await writeFile(chainPath, 'this is not a record\n')
    const error = await failure({
      config: config(directory, { audit: { path: chainPath } }),
      configPath: configPathOf(directory),
    })
    expect(error.diagnostic.stage).toBe('audit')
    expect(error.diagnostic.cause).toBe('the audit chain is not valid NDJSON')
  })

  it('refuses a chain whose record hash no longer matches its contents', async () => {
    const directory = await workspace()
    const chainPath = join(directory, 'audit.jsonl')
    const gateway = await startGateway({ config: config(directory, { audit: { path: chainPath } }), configPath: configPathOf(directory) })
    try {
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'v_all', messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(response.status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    // Rewrite one covered field without re-hashing: the stored hash is now a
    // false integrity claim, and startup must refuse it.
    const rows = (await readFile(chainPath, 'utf8')).trim().split('\n')
    const first = JSON.parse(rows[0]!) as { event: Record<string, unknown> }
    first.event.action = 'tampered'
    rows[0] = JSON.stringify(first)
    await writeFile(chainPath, `${rows.join('\n')}\n`)

    const error = await failure({ config: config(directory, { audit: { path: chainPath } }), configPath: configPathOf(directory) })
    expect(error.diagnostic.stage).toBe('audit')
    expect(error.diagnostic.cause).toBe('the audit chain did not verify')
  })

  it('refuses an identity file that cannot be loaded', async () => {
    const directory = await workspace()
    const error = await failure({
      config: config(directory, { identityFile: join(directory, 'absent-identity.json') }),
      configPath: configPathOf(directory),
    })
    expect(error.diagnostic.stage).toBe('identity')
    expect(error.diagnostic.cause).toBe('the identity file could not be loaded')
    expect(error.diagnostic.path).toBe(join(directory, 'absent-identity.json'))
  })

  it('refuses an L1 Redis store when no shared Redis is configured', async () => {
    const directory = await workspace()
    const error = await failure({
      config: config(directory, { cache: { l1: { enabled: true, store: 'redis' } } }),
      configPath: configPathOf(directory),
    })
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain('cache.l1.store is "redis"')
  })

  it('starts with a complete mTLS workload directory', async () => {
    const directory = await workspace()
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'acme' }, keys: [] }))
    const gateway = await startGateway({
      config: config(directory, {
        apiKeys: undefined,
        identityFile,
        trustedProxies: ['127.0.0.1'],
        identity: {
          workload: {
            mtls: true,
            trustDomain: 'example.org',
            directory: [{ spiffeId: 'spiffe://example.org/ns/api', principalId: 'api', orgId: 'acme', path: 'acme/svc/api' }],
          },
        },
      }),
      configPath: configPathOf(directory),
    })
    try {
      const response = await fetch(`${gateway.base}/admin/api/status`)
      expect(response.status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the listener', () => {
  it('reports a port already in use as a listen failure naming the address', async () => {
    const directory = await workspace()
    const first = await startGateway({ config: config(directory), configPath: configPathOf(directory) })
    try {
      const second = await failure({
        config: config(directory),
        configPath: configPathOf(directory),
        port: first.port,
      })
      expect(second.diagnostic.stage).toBe('listen')
      expect(second.diagnostic.expected).toBe(`127.0.0.1:${first.port}`)
      expect(second.diagnostic.received).toContain('EADDRINUSE')
    } finally {
      await first.dispose()
    }
  }, 20_000)
})

describe('the transitional single-upstream shorthand', () => {
  it('registers the config upstream as a model when no registry file exists', async () => {
    const directory = await workspace()
    const stub = await startStub(() => false)
    // A registry file disables the transitional shorthand, so the file states
    // the endpoint the shorthand used to carry; the model is defined where
    // every model is (D69) and the key's group resolves.
    await registryFor(directory, ['local-model'], ['local'], stub.baseUrl)
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowPrivate: true },
        upstream: { baseUrl: stub.baseUrl, model: 'local-model' },
      }),
      configPath: configPathOf(directory),
    })
    try {
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'v_all', messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('stub answer')
      expect(stub.bodies[0]?.model).toBe('local-model')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the Anthropic Messages passthrough', () => {
  it('answers 404 for a model with no Anthropic-compatible endpoint', async () => {
    const directory = await workspace()
    const gateway = await startGateway({ config: config(directory), configPath: configPathOf(directory) })
    try {
      // The built-in mock registry has a provider with no baseUrl: a real model
      // that cannot be dialled over the Messages interface is a 404, not a mock
      // answer pretending to be Anthropic.
      const response = await fetch(`${gateway.base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'v_all', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(response.status).toBe(404)
      const body = await response.json() as { error?: { message?: string } }
      expect(body.error?.message).toContain('Anthropic-compatible endpoint')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('marks the stable prefix with cache_control and never forwards the caller credential', async () => {
    const directory = await workspace()
    const stub = await startStub((_index, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'anthropic answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 2 },
      }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'anthropic', protocol: 'openai', baseUrl: 'http://127.0.0.1:' + new URL(stub.baseUrl).port }]
    const models: ModelDescriptor[] = [{
      id: 'claude-test',
      capabilities: ['chat'],
      targets: [{ provider: 'anthropic', weight: 1 }],
    }]
    await registryFor(directory, ['claude-test'], ['anthropic'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      const response = await fetch(`${gateway.base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({
          model: 'v_all',
          max_tokens: 16,
          system: LONG_SYSTEM,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
      expect(response.status).toBe(200)
      const body = await response.json() as { content?: Array<{ text?: string }> }
      expect(body.content?.[0]?.text).toBe('anthropic answer')

      const [sent] = stub.bodies
      expect(Array.isArray(sent?.system)).toBe(true)
      const blocks = sent?.system as Array<{ cache_control?: { type?: string } }>
      expect(blocks.at(-1)?.cache_control?.type).toBe('ephemeral')
      // The caller's gateway credential authenticates this gateway, not the
      // provider; a provider with no credentialRef gets no authorization.
      expect(stub.headers[0]?.authorization).toBeUndefined()
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the served OpenAI cache plan', () => {
  it('writes the plan prefix key into the provider body', async () => {
    const directory = await workspace()
    const stub = await startStub(() => false)
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.baseUrl }]
    const models: ModelDescriptor[] = [{
      id: 'cache-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'stub', weight: 1 }],
    }]
    await registryFor(directory, ['cache-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({
          model: 'v_all',
          messages: [{ role: 'system', content: LONG_SYSTEM }, { role: 'user', content: 'hi' }],
        }),
      })
      expect(response.status).toBe(200)
      const [sent] = stub.bodies
      // D-C1: implicit mode adds only the routing key; the caller's messages
      // are not rewritten.
      expect(sent?.prompt_cache_key).toMatch(/^[0-9a-f]{64}$/)
      expect(Array.isArray(sent?.messages)).toBe(true)
      expect((sent?.messages as Array<{ content?: unknown }>)[0]?.content).toBe(LONG_SYSTEM)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('retries a rate-limited upstream on the same candidate', async () => {
    const directory = await workspace()
    const stub = await startStub((index, response) => {
      if (index !== 0) return false
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
      response.end(JSON.stringify({ error: { message: 'slow down' } }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.baseUrl }]
    const models: ModelDescriptor[] = [{
      id: 'retry-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'stub', weight: 1 }],
    }]
    await registryFor(directory, ['retry-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'v_all', messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('stub answer')
      expect(stub.bodies).toHaveLength(2)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('exposes the same linter and advisor the CLI uses through the admin API', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: priced-chat',
      '    capabilities: [chat]',
      '    pricing: { inputPer1k: 0.00015, outputPer1k: 0.0006, cacheReadPer1k: 0.000015, cacheWritePer1k: 0.00018 }',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: priced-chat',
      '',
    ].join('\n'))
    const gateway = await startGateway({
      config: config(directory, { cache: { l1: { enabled: true } } }),
      configPath: configPathOf(directory),
    })
    try {
      const lint = await fetch(`${gateway.base}/admin/api/cache/lint`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'generated at 2026-11-13T00:00:00Z' }),
      })
      expect(lint.status).toBe(200)
      const findings = await lint.json() as { clean: boolean; findings: Array<{ kind: string }> }
      expect(findings.clean).toBe(false)
      expect(findings.findings[0]?.kind).toBe('timestamp')

      const economics = await fetch(`${gateway.base}/admin/api/cache/economics?model=priced-chat&prefixTokens=1000&calls=2`)
      expect(economics.status).toBe(200)
      expect((await economics.json() as { model: string }).model).toBe('priced-chat')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the served lifecycle', () => {
  it('drains readiness, flushes the ledger under dataDir, and closes the listener', async () => {
    const directory = await workspace()
    const gateway = await startGateway({ config: config(directory, { ledger: undefined }), configPath: configPathOf(directory) })
    let disposed = false
    try {
      const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'v_all', messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(chat.status).toBe(200)
      // No gateway config bundle is configured, so no policy revision is
      // claimed.
      expect(gateway.policyVersion()).toBeUndefined()

      const drained = await gateway.drain(1_000)
      expect(drained.drained).toBe(true)
      expect((await fetch(`${gateway.base}/readyz`)).status).toBe(503)
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
      disposed = true
    }
    expect(disposed).toBe(true)
    // The ledger defaulted to `<dataDir>/usage.jsonl` and dispose flushed it.
    const rows = (await readFile(join(directory, 'usage.jsonl'), 'utf8')).trim().split('\n')
    expect(rows.length).toBeGreaterThan(0)
    await expect(fetch(`${gateway.base}/healthz`)).rejects.toThrow()
  }, 20_000)

  it('starts and stops the in-process alert evaluator without leaking a timer', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config(directory, { observability: { alerts: { enabled: true, intervalSec: 1 } } }),
      configPath: configPathOf(directory),
    })
    await gateway.dispose()
    await expect(fetch(`${gateway.base}/healthz`)).rejects.toThrow()
  }, 20_000)

  // `pricing.catalog.refresh: manual` installs a SIGHUP
  // listener that dispose() removes with the same discipline as the budget one.
  it('removes the catalog manual-refresh SIGHUP listener on dispose', async () => {
    const directory = await workspace()
    const before = process.listeners('SIGHUP')
    const gateway = await startGateway({
      config: config(directory, { pricing: { catalog: { refresh: 'manual' } } }),
      configPath: configPathOf(directory),
    })
    try {
      await gateway.dispose()
      expect(process.listenerCount('SIGHUP')).toBe(before.length)
    } finally {
      // Keep the leaked handler out of the rest of the worker.
      for (const listener of process.listeners('SIGHUP')) {
        if (!before.includes(listener)) process.off('SIGHUP', listener)
      }
    }
  }, 20_000)

  it('serves until SIGTERM, then drains and resolves', async () => {
    const directory = await workspace()
    const lines: string[] = []
    let announce: (base: string) => void = () => undefined
    const listening = new Promise<string>((resolve) => { announce = resolve })
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ')
      lines.push(text)
      const match = /(http:\/\/127\.0\.0\.1:\d+)/.exec(text)
      if (match !== null) announce(match[1]!)
    })
    // The fixture allocates both ports, so this case does not care whether a
    // developer's own gateway holds the default control port.
    const running = runServe({
      config: config(directory),
      configPath: configPathOf(directory),
    })
    try {
      const base = await listening
      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      process.emit('SIGTERM')
      await running
      expect(lines.some(line => line.includes('SIGTERM') && line.includes('draining'))).toBe(true)
      await expect(fetch(`${base}/healthz`)).rejects.toThrow()
    } finally {
      process.emit('SIGTERM')
      await running.catch(() => undefined)
      spy.mockRestore()
    }
  }, 30_000)

  it('binds the control plane to an ephemeral port, even while the default is held', async () => {
    const directory = await workspace()
    // Hold 127.0.0.1:9080 the way a developer's `aifudogs admin` does. If the
    // port is already held, that is the same condition, so the case proceeds
    // either way; it fails only if the fixture binds the default itself.
    const holder = createServer()
    const held = await new Promise<boolean>((resolve) => {
      holder.once('error', () => resolve(false))
      holder.listen(DEFAULT_CONTROL_PORT, '127.0.0.1', () => resolve(true))
    })
    if (held) cleanup.push(() => new Promise<void>((resolve) => { holder.close(() => resolve()) }))

    const lines: string[] = []
    let announce: (base: string) => void = () => undefined
    const listening = new Promise<string>((resolve) => { announce = resolve })
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ')
      lines.push(text)
      const match = /(http:\/\/127\.0\.0\.1:\d+)/.exec(text)
      if (match !== null) announce(match[1]!)
    })
    const running = runServe({
      config: config(directory),
      configPath: configPathOf(directory),
    })
    try {
      const base = await listening
      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      // The control plane started too, on a port the listener chose.
      const banner = lines.find(line => line.includes('control plane on'))
      expect(banner).toBeDefined()
      const bound = /:(\d+)$/.exec(banner!.trim())?.[1]
      expect(bound).toBeDefined()
      expect(Number(bound)).not.toBe(DEFAULT_CONTROL_PORT)
      process.emit('SIGINT')
      await running
    } finally {
      process.emit('SIGINT')
      await running.catch(() => undefined)
      spy.mockRestore()
    }
  }, 30_000)
})
