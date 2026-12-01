// SPDX-License-Identifier: Apache-2.0
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startControlPlane } from '../src/control.ts'
import { runServe, startGateway, STAGED_DEPLOYMENT_CONFIG } from '../src/serve.ts'
import type { StartOptions } from '../src/serve.ts'
import {
  auditExportConfig,
  guardrailConfig,
  loadConfig,
  redactConfig,
  retryConfig,
  workloadIdentityConfig,
} from '../src/config.ts'
import type { CliConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * Round two: the branch outcomes behind the composition root's optional
 * sections. Every optional field is either honoured or refused; a test
 * here drives the configured side of a branch that the defaults never reach.
 *
 * A listener binds an ephemeral port and is closed in `finally`; a stub server
 * is closed with `closeAllConnections()` so a hanging stream cannot outlive the
 * case.
 */

const API_KEY = 'sk-gw-serve-config-2'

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
 * A role no longer grants chat: the entitlement does. `models:list`
 * is named because `All` never implies discovery.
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

const ENV_NAMES = [
  'AIFUDOGS_TEST_UPSTREAM_KEY',
  'AIFUDOGS_TEST_SPLUNK_TOKEN',
  'AIFUDOGS_TEST_NDJSON_TOKEN',
  'AIFUDOGS_CONSOLE_DIR',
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

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-serve-config-2-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await registryFor(directory, ['mock-chat'])
  return directory
}

/** The minimum a gateway needs to serve. */
/**
 * The minimum a gateway needs to serve.
 *
 * Both listeners take an ephemeral port, for the reason in
 * `serve-config.spec.ts`: the fixture must never bind `DEFAULT_CONTROL_PORT`
 * just because a developer's own console holds it.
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

function configPathOf(directory: string): string {
  return join(directory, 'gateway.config.yaml')
}

/**
 * Write the registry file the deployment reads, with `GROUP` over the ids.
 *
 * The file is where a model and a virtual model are defined (D69); a key's VM
 * must exist in it. When a test injects descriptors, the file's model list is
 * replaced but its virtual models are not, so the ids must match.
 * @param directory - the deployment directory.
 * @param modelIds - the model ids the test serves.
 * @param providerIds - the providers the file declares.
 */
async function registryFor(
  directory: string,
  modelIds: readonly string[],
  providerIds: readonly string[] = ['mock'],
): Promise<void> {
  await writeFile(join(directory, 'registry.yaml'), [
    'version: 1',
    'providers:',
    ...providerIds.flatMap(id => [`  - id: ${id}`, '    protocol: openai']),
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

/** One received request. */
interface Received {
  readonly method?: string
  readonly path: string
  readonly body: string
  readonly headers: IncomingMessage['headers']
}

/** A stub upstream / control plane that answers a caller-supplied route. */
interface Stub {
  readonly base: string
  readonly received: Received[]
  /** Resolve once a path has been received. */
  waitFor(path: string): Promise<Received>
}

/**
 * Start an HTTP stub.
 * @param answer - answer one request; return true when it wrote the response.
 * @returns the base URL, the requests, and a path waiter.
 */
async function startStub(
  answer: (request: Received, response: ServerResponse, index: number) => boolean,
): Promise<Stub> {
  const received: Received[] = []
  const waiters = new Map<string, Array<(request: Received) => void>>()
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const entry: Received = {
        ...(request.method !== undefined ? { method: request.method } : {}),
        path: request.url ?? '/',
        body: Buffer.concat(chunks).toString('utf8'),
        headers: request.headers,
      }
      received.push(entry)
      for (const waiter of waiters.get(entry.path.split('?')[0]!) ?? []) waiter(entry)
      waiters.delete(entry.path.split('?')[0]!)
      if (answer(entry, response, received.length - 1)) return
      response.writeHead(404).end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => resolve())
  }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return {
    base: `http://127.0.0.1:${address.port}`,
    received,
    waitFor: (path: string) => {
      const existing = received.find(entry => entry.path.split('?')[0] === path)
      if (existing !== undefined) return Promise.resolve(existing)
      return new Promise<Received>((resolve) => {
        const list = waiters.get(path) ?? []
        list.push(resolve)
        waiters.set(path, list)
      })
    },
  }
}

/** An OpenAI-compatible stub that streams one answer. */
async function startChatStub(answer?: (index: number, response: ServerResponse) => boolean): Promise<Stub> {
  return startStub((_request, response, index) => {
    if (answer !== undefined && answer(index, response)) return true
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
    return true
  })
}

/** The longest possible stable prefix: enough for the 1024-token cache minimum. */
const LONG_SYSTEM = `You are a careful assistant. ${'The stable prefix is long and worth caching. '.repeat(140)}`

/**
 * One chat request to the fixture's **virtual-model** address.
 *
 * Every fixture declares one VM (`GROUP`) over the models its deployment
 * serves, so the address is the VM itself: `<vm>/<model>` is not an address
 * A fixture that serves several models on purpose uses
 * {@link chatPinned} to say which one it means.
 * @param base - the listener.
 * @param body - extra fields on the request body.
 * @returns the response.
 */
async function chat(base: string, body: Record<string, unknown> = {}): Promise<Response> {
  return chatPinned(base, GROUP, body)
}

/**
 * One chat request to an explicit model address.
 *
 * `<provider>/<model>` pins one pair; the VM address walks the ring. A test
 * that needs a specific model of a multi-model VM pins it.
 * @param base - the listener.
 * @param address - the model address.
 * @param body - extra fields on the request body.
 * @returns the response.
 */
async function chatPinned(base: string, address: string, body: Record<string, unknown> = {}): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: address, messages: [{ role: 'user', content: 'hi' }], ...body }),
  })
}

describe('the remaining guardrail and config-read branches', () => {
  it('resolves per-tenant categories, a reasoning mode and a window size', () => {
    const resolved = guardrailConfig({
      guardrail: {
        mode: 'block',
        categories: { pii: 'revise' },
        tenants: {
          acme: { mode: 'revise', categories: { secret: 'block' } },
          plain: {},
        },
        reasoning: { mode: 'off' },
        windowSize: 2_048,
      },
    }, 'c')
    expect(resolved?.tenants.acme?.categories.secret).toBe('block')
    expect(resolved?.tenants.plain?.categories).toEqual({})
    expect(resolved?.reasoning).toBe('off')
    expect(resolved?.windowSize).toBe(2_048)
    // The window is optional: the default is reported as absent.
    expect(guardrailConfig({ guardrail: {} }, 'c')?.windowSize).toBeUndefined()
  })

  it('refuses a reasoning mode and a window it cannot honour', () => {
    expect(startupError(() => guardrailConfig({ guardrail: { reasoning: { mode: 'revise' } } }, 'c'))
      .diagnostic.expected).toBe('monitor, block, or off')
    expect(startupError(() => guardrailConfig({ guardrail: { windowSize: -1 } }, 'c'))
      .diagnostic.expected).toBe('a non-negative integer')
  })

  it('loads an empty file and refuses a scalar document', async () => {
    const directory = await workspace()
    const path = join(directory, 'gateway.config.yaml')
    await writeFile(path, '')
    const empty = loadConfig(path)
    expect(empty.found).toBe(true)
    expect(empty.config.port).toBe(8080)

    await writeFile(path, '42\n')
    expect(startupError(() => loadConfig(path)).diagnostic.received).toBe('number')

    await writeFile(path, '- one\n- two\n')
    expect(startupError(() => loadConfig(path)).diagnostic.received).toBe('array')

    // A literal null is an empty deployment too.
    await writeFile(path, 'null\n')
    expect(loadConfig(path).config.port).toBe(8080)
  })

  it('prefers an inline secret only when the named variable is empty', () => {
    process.env.AIFUDOGS_TEST_SPLUNK_TOKEN = ''
    const sink = auditExportConfig({
      audit: { export: { driver: 'splunk', url: 'https://splunk.test', token: 'inline', tokenEnv: 'AIFUDOGS_TEST_SPLUNK_TOKEN' } },
    }, 'c')
    expect(sink?.sink).toBeDefined()
  })

  it('carries every optional export setting the drivers accept', () => {
    process.env.AIFUDOGS_TEST_NDJSON_TOKEN = 'bearer'
    expect(auditExportConfig({
      audit: { export: { driver: 'ndjson', url: 'https://siem.test', tokenEnv: 'AIFUDOGS_TEST_NDJSON_TOKEN' } },
    }, 'c')?.sink).toBeDefined()
    expect(auditExportConfig({
      audit: { export: { driver: 'splunk', url: 'https://splunk.test', token: 't', source: 'gw', sourcetype: 'audit', host: 'h' } },
    }, 'c')?.sink).toBeDefined()
    expect(auditExportConfig({
      audit: { export: { driver: 'elastic', url: 'https://es.test', index: 'audit', apiKey: 'k' } },
    }, 'c')?.sink).toBeDefined()
    expect(auditExportConfig({
      audit: { export: { driver: 'elastic', url: 'https://es.test', index: 'audit', username: 'u', password: 'p' } },
    }, 'c')?.sink).toBeDefined()
    // A basic-auth user without a password is still a valid sink.
    expect(auditExportConfig({
      audit: { export: { driver: 'elastic', url: 'https://es.test', index: 'audit', username: 'u' } },
    }, 'c')?.sink).toBeDefined()
    // The optional labels and key are genuinely optional.
    expect(auditExportConfig({ audit: { export: { driver: 'loki', url: 'https://loki.test' } } }, 'c')?.sink).toBeDefined()
    expect(auditExportConfig({ audit: { export: { driver: 'kafka', topic: 't', brokers: ['k:9092'] } } }, 'c')?.sink).toBeDefined()
  })

  it('refuses a workload entry whose SPIFFE id is not a string', () => {
    const error = startupError(() => workloadIdentityConfig({
      trustedProxies: ['10.0.0.1'],
      identity: {
        workload: {
          mtls: true,
          trustDomain: 'example.org',
          directory: [{ spiffeId: 42 as never, principalId: 'p', orgId: 'o', path: 'o' }],
        },
      },
    }, 'c'))
    expect(error.diagnostic.received).toBe('a non-string id')
  })

  it('validates each retry class and refuses a non-retry one', () => {
    const resolved = retryConfig({
      retry: { enabled: true, attempts: 2, classes: { 'rate-limited': { attempts: 1, initialDelayMs: 10, maxDelayMs: 20, jitterRatio: 0.5 } } },
    }, 'c')
    expect(resolved?.classes?.['rate-limited']?.attempts).toBe(1)
    expect(startupError(() => retryConfig({ retry: { classes: { auth: {} } } }, 'c')).diagnostic.expected)
      .toContain('rate-limited')
  })

  it('redacts a secret inside a list as well as an object', () => {
    const redacted = redactConfig({
      trustedProxies: ['10.0.0.1'],
      upstream: { apiKey: 'sk-upstream' },
      state: { redis: { url: 'redis://:pw@cache:6379' } },
    })
    // The list is walked, and the nested credential is redacted while the host
    // survives for support.
    expect(redacted.trustedProxies).toEqual(['10.0.0.1'])
    expect(redacted.upstream?.apiKey).toBe('[redacted]')
    expect(redacted.state?.redis?.url).toBe('redis://[redacted]@cache:6379')
  })
})

describe('the price card built from the registry', () => {
  const registry = [
    'version: 1',
    'providers:',
    '  - id: mock',
    '    protocol: openai',
    'models:',
    '  - id: rich-chat',
    '    capabilities: [chat]',
    '    pricing:',
    '      inputPer1k: 0.001',
    '      outputPer1k: 0.002',
    '      cacheReadPer1k: 0.0001',
    '      cacheWritePer1k: 0.0012',
    '      cacheWrite5mPer1k: 0.0013',
    '      cacheWrite30mPer1k: 0.0014',
    '      cacheWrite1hPer1k: 0.0015',
    '      cacheWrite12hPer1k: 0.0016',
    '      reasoningPer1k: 0.003',
    '      tiers:',
    '        - fromInputTokens: 1000',
    '          inputPer1k: 0.002',
    '          outputPer1k: 0.003',
    '          cacheReadPer1k: 0.0002',
    '          cacheWritePer1k: 0.0022',
    '          cacheWrite5mPer1k: 0.0023',
    '          cacheWrite30mPer1k: 0.0024',
    '          cacheWrite1hPer1k: 0.0025',
    '          cacheWrite12hPer1k: 0.0026',
    '          reasoningPer1k: 0.004',
    '        - fromInputTokens: 500',
    '          inputPer1k: 0.0005',
    '          outputPer1k: 0.0006',
    '    targets:',
    '      - provider: mock',
    '        model: shared-upstream',
    '  - id: second-chat',
    '    capabilities: [chat]',
    '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
    '    targets:',
    '      - provider: mock',
    '        model: shared-upstream',
    '  - id: third-chat',
    '    capabilities: [chat]',
    '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
    '    targets:',
    '      - provider: mock',
    '        model: third-upstream',
    '  - id: registry-priced',
    '    capabilities: [chat]',
    '    priceSource: registry',
    '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
    '    targets:',
    '      - provider: mock',
    '  - id: aaa-first',
    '    capabilities: [chat]',
    '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
    '    targets:',
    '      - provider: mock',
    '        model: aaa-upstream',
    '  - id: registry-unpriced',
    '    capabilities: [chat]',
    '    targets:',
    '      - provider: mock',
    'virtualModels:',
    '  - id: v_all',
    '    models:',
    ...['rich-chat', 'second-chat', 'third-chat', 'registry-priced', 'aaa-first', 'registry-unpriced']
      .map(id => `      - model: ${id}`),
    '',
  ].join('\n')

  it('serves a registry-priced model and an unpriced one from the same card', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), registry)
    const gateway = await startGateway({ config: config(directory), configPath: configPathOf(directory) })
    try {
      // A model with no rates is served without a fabricated cost, and a
      // `priceSource: registry` model is priced from the card built here.
      expect((await chatPinned(gateway.base, 'mock/registry-unpriced')).status).toBe(200)
      expect((await chatPinned(gateway.base, 'mock/registry-priced')).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the served cache and Anthropic variations', () => {
  it('asks for explicit cache options only when the deployment sets a mode', async () => {
    const directory = await workspace()
    const stub = await startChatStub()
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'cache-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['cache-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowlist: ['127.0.0.1'] },
        cache: { l0: { openAiMode: 'explicit', openAiTtl: '12h', supportsOptions: true } },
      }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base, {
        messages: [{ role: 'system', content: LONG_SYSTEM }, { role: 'user', content: 'hi' }],
      })).status).toBe(200)
      const sent = JSON.parse(stub.received[0]?.body ?? '{}') as {
        prompt_cache_options?: { mode?: string; ttl?: string }
        messages?: Array<{ content?: unknown }>
      }
      expect(sent.prompt_cache_options).toEqual({ mode: 'explicit', ttl: '12h' })
      // The explicit mode marks the last stable message with a breakpoint.
      expect(Array.isArray(sent.messages?.[0]?.content)).toBe(true)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('records the implicit TTL when the model advertises prompt_cache_options support', async () => {
    const directory = await workspace()
    const stub = await startChatStub()
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'cache-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['cache-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowlist: ['127.0.0.1'] },
        // No openAiMode: the default is implicit. The model advertises support,
        // so the declared TTL must reach the wire.
        cache: { l0: { openAiTtl: '12h', supportsOptions: true } },
      }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base, {
        messages: [{ role: 'system', content: LONG_SYSTEM }, { role: 'user', content: 'hi' }],
      })).status).toBe(200)
      const sent = JSON.parse(stub.received[0]?.body ?? '{}') as {
        prompt_cache_key?: string
        prompt_cache_options?: { mode?: string; ttl?: string }
        messages?: Array<{ content?: unknown }>
      }
      expect(sent.prompt_cache_options).toEqual({ mode: 'implicit', ttl: '12h' })
      expect(sent.prompt_cache_key).toBeTypeOf('string')
      // Implicit mode keeps the provider's breakpoint: no gateway marker.
      expect(Array.isArray(sent.messages?.[1]?.content)).toBe(false)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('omits prompt_cache_options when the model does not advertise support', async () => {
    const directory = await workspace()
    const stub = await startChatStub()
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'cache-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['cache-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowlist: ['127.0.0.1'] },
        // A declared TTL without the capability is inert by design:
        // no option field, never a fake success.
        cache: { l0: { openAiTtl: '12h' } },
      }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base, {
        messages: [{ role: 'system', content: LONG_SYSTEM }, { role: 'user', content: 'hi' }],
      })).status).toBe(200)
      const sent = JSON.parse(stub.received[0]?.body ?? '{}') as { prompt_cache_options?: unknown }
      expect(sent.prompt_cache_options).toBeUndefined()
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('refuses an out-of-enum OpenAI cache TTL at load time', async () => {
    const directory = await workspace()
    const path = configPathOf(directory)
    await writeFile(path, [
      'bootstrap:',
      '  instanceId: ttl-test',
      'deploymentConfig:',
      '  cache:',
      '    l0:',
      "      openAiTtl: '1h'",
      'accessPolicy:',
      '  authority: control-db',
      '  org: default',
      'budget:',
      '  authority: control-db',
      'modelRegistry:',
      '  authority: control-db',
      'priceCatalog:',
      '  authority: report',
      '',
    ].join('\n'))
    expect(startupError(() => loadConfig(path)).diagnostic.expected).toContain('30m')
  })

  it('leaves a short Anthropic prefix unmarked and records why', async () => {
    const directory = await workspace()
    const stub = await startStub((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        id: 'msg_short',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'short answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 2, output_tokens: 2 },
      }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'anthropic', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'claude-test', capabilities: ['chat'], targets: [{ provider: 'anthropic', weight: 1 }] }]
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
          // The VM address is the one every fixture key holds.
          model: 'v_all',
          max_tokens: 8,
          system: 'be brief',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
      expect(response.status).toBe(200)
      const sent = JSON.parse(stub.received[0]?.body ?? '{}') as { system?: unknown }
      // Below the cache minimum the caller's bytes are forwarded unchanged.
      expect(sent.system).toBe('be brief')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('forwards the Anthropic headers and the provider credential, and honours an egress allowlist', async () => {
    const directory = await workspace()
    process.env.AIFUDOGS_TEST_UPSTREAM_KEY = 'sk-provider-secret'
    const stub = await startStub((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        id: 'msg_headers',
        type: 'message',
        role: 'assistant',
        model: 'claude-test',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }))
      return true
    })
    const providers: ModelProvider[] = [{
      id: 'anthropic',
      protocol: 'openai',
      baseUrl: stub.base,
      credentialRef: 'AIFUDOGS_TEST_UPSTREAM_KEY',
    }]
    const models: ModelDescriptor[] = [{ id: 'claude-test', capabilities: ['chat'], targets: [{ provider: 'anthropic', weight: 1 }] }]
    await registryFor(directory, ['claude-test'], ['anthropic'])
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowlist: ['127.0.0.1'] },
        cache: { l0: { ttl: '1h', maxBreakpoints: 2 } },
      }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      const response = await fetch(`${gateway.base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${API_KEY}`,
          'anthropic-version': '2024-01-01',
          'anthropic-beta': 'prompt-caching-2024-07-31',
        },
        body: JSON.stringify({ model: 'v_all', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] }),
      })
      expect(response.status).toBe(200)
      const sent = stub.received[0]
      expect(sent?.headers.authorization).toBe('Bearer sk-provider-secret')
      expect(sent?.headers['anthropic-version']).toBe('2024-01-01')
      expect(sent?.headers['anthropic-beta']).toBe('prompt-caching-2024-07-31')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the served optional sections', () => {
  it('starts with compression, listener gzip, a guardrail policy and price overrides', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: priced-chat',
      '    capabilities: [chat]',
      '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: priced-chat',
      '',
    ].join('\n'))
    const gateway = await startGateway({
      config: config(directory, {
        compression: { stage: 'extractive' },
        server: { compression: 'gzip' },
        guardrail: {
          mode: 'monitor',
          categories: { pii: 'block' },
          tenants: { dev: { mode: 'revise', categories: { secret: 'block' } } },
          reasoning: { mode: 'block' },
          windowSize: 2_048,
        },
        pricing: { serviceTier: 'batch', tenantDiscount: 0.8 },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    const rows = (await readFile(join(directory, 'usage.jsonl'), 'utf8')).trim().split('\n')
    const row = JSON.parse(rows[0]!) as { costMicros?: number }
    expect(typeof row.costMicros).toBe('number')
  }, 20_000)

  it('writes a span log when the section names a path', async () => {
    const directory = await workspace()
    const spansPath = join(directory, 'spans.jsonl')
    const gateway = await startGateway({
      config: config(directory, { observability: { spans: { path: spansPath } } }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    expect((await readFile(spansPath, 'utf8')).trim().length).toBeGreaterThan(0)
  }, 20_000)

  it('honours an explicit span opt-out and an alerts default interval', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config(directory, {
        observability: { spans: { enabled: false, path: join(directory, 'spans.jsonl') }, alerts: {} },
      }),
      configPath: configPathOf(directory),
    })
    await gateway.dispose()
    await expect(readFile(join(directory, 'spans.jsonl'), 'utf8')).rejects.toThrow()
  }, 20_000)

  it('builds a memory L1 store with its bounds and reports its stats', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config(directory, { cache: { l1: { enabled: true, streaming: false, maxEntries: 100, maxEntryBytes: 1_024 } } }),
      configPath: configPathOf(directory),
    })
    try {
      const status = await fetch(`${gateway.base}/admin/api/status`)
      expect(status.status).toBe(200)
      const snapshot = await status.json() as { cache?: { L1?: { enabled?: boolean; entries?: number } } }
      expect(snapshot.cache?.L1?.enabled).toBe(true)
      expect(typeof snapshot.cache?.L1?.entries).toBe('number')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('probes a provider that declares a probe and reports readiness', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/health') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const providers: ModelProvider[] = [
      {
        id: 'probed',
        protocol: 'openai',
        baseUrl: stub.base,
        headers: { 'x-provider': 'probed' },
        probe: { enabled: true, healthPath: '/health', required: true, timeoutMs: 500 },
      },
      {
        // A probe with only the switch set uses every default.
        id: 'default-probe',
        protocol: 'openai',
        baseUrl: stub.base,
        probe: { enabled: true },
      },
    ]
    const models: ModelDescriptor[] = [
      { id: 'probed-chat', capabilities: ['chat'], targets: [{ provider: 'probed', weight: 1 }] },
      { id: 'default-probe-chat', capabilities: ['chat'], targets: [{ provider: 'default-probe', weight: 1 }] },
    ]
    await registryFor(directory, ['probed-chat', 'default-probe-chat'], ['probed', 'default-probe'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await fetch(`${gateway.base}/readyz`)).status).toBe(200)
      expect(stub.received.some(entry => entry.path === '/health')).toBe(true)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('builds both federated verifiers with and without their optional settings', async () => {
    const directory = await workspace()
    const identityFile = join(directory, 'identity.json')
    await writeFile(identityFile, JSON.stringify({ version: 1, org: { orgId: 'acme' }, keys: [] }))
    const gateway = await startGateway({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        identityFile,
        federated: {
          oidc: {
            issuer: 'https://idp.test',
            audience: 'https://gateway.test',
            jwksUri: 'https://idp.test/jwks.json',
            clockToleranceSec: 10,
            cooldownMs: 5_000,
          },
          serviceAccount: {
            issuer: 'https://idp.test',
            audience: 'https://gateway.test',
            jwksUri: 'https://idp.test/jwks.json',
            clockToleranceSec: 10,
            cooldownMs: 5_000,
          },
        },
      },
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/admin/api/status`)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }

    // The same families with every optional field omitted take the defaults.
    const minimal = await startGateway({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        identityFile,
        federated: {
          oidc: { issuer: 'https://idp.test', audience: 'https://gateway.test', jwksUri: 'https://idp.test/jwks.json' },
          serviceAccount: { issuer: 'https://idp.test', audience: 'https://gateway.test', jwksUri: 'https://idp.test/jwks.json' },
        },
      },
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${minimal.base}/healthz`)).status).toBe(200)
    } finally {
      await minimal.dispose()
    }
  }, 20_000)

  it('refuses the retired budget signing secret before the snapshot read', async () => {
    const directory = await workspace()
    const error = await failure({
      config: {
        port: 0,
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        apiKeys: [fixtureKey({ roles: ['admin'] })],
        audit: { enabled: false },
        budgets: { signerSecret: 's' },
      },
      configPath: configPathOf(directory),
      // A priced model so the failure is the missing source, not the pre-flight.
      models: [{
        id: 'mock-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'mock' }],
        pricing: { inputPer1k: 1, outputPer1k: 1 },
      }],
    })
    // The secret names no channel, so the retired key is refused rather than
    // silently ignored: one severity, matching the file loader (AP8).
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toBe('budgets.signerSecret is no longer part of the gateway configuration')
  }, 20_000)

  it('resolves host, dataDir and audit paths from the built-in defaults when the config omits them', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: {
        port: 0,
        ledger: join(directory, 'usage.jsonl'),
        apiKeys: [fixtureKey({ roles: ['admin'] })],
        audit: { enabled: false },
      },
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the audit chain and its export', () => {
  it('anchors unsigned checkpoints and exports a record on close', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/audit') return false
      response.writeHead(200).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        audit: {
          checkpoint: { unsigned: true },
          // Async durability requires a live export timer (D10); the drain
          // still performs the final flush these tests assert on.
          export: { driver: 'ndjson', url: `${stub.base}/audit`, batchSize: 1, intervalMs: 60_000 },
        },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    const exported = await stub.waitFor('/audit')
    // The NDJSON sink writes one record per line.
    const lines = exported.body.trim().split('\n').filter(line => line.length > 0)
    expect(lines.length).toBeGreaterThan(0)
    expect((JSON.parse(lines[0]!) as { seq?: number }).seq).toBe(1)
    // The publisher is mandatory before an export, so an anchor exists too.
    const anchors = await readFile(join(directory, 'audit.anchors.jsonl'), 'utf8')
    expect(anchors.trim().length).toBeGreaterThan(0)
  }, 20_000)

  it('signs a checkpoint with a configured Ed25519 key', async () => {
    const directory = await workspace()
    const keyPath = join(directory, 'checkpoint.pem')
    const { privateKey } = generateKeyPairSync('ed25519')
    await writeFile(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
    const gateway = await startGateway({
      config: config(directory, { audit: { checkpoint: { signingKey: keyPath, kid: 'audit-1' } } }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    const anchors = (await readFile(join(directory, 'audit.anchors.jsonl'), 'utf8')).trim().split('\n')
    const anchor = JSON.parse(anchors[0]!) as { signature?: string; alg?: string }
    expect(anchor.alg).toBe('Ed25519')
    expect(typeof anchor.signature).toBe('string')
  }, 20_000)

  it('warns at startup about a checkpoint cadence that outruns the writer and reports the publisher state', async () => {
    const directory = await workspace()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const gateway = await startGateway({
      config: config(directory, {
        audit: { checkpoint: { unsigned: true, everyRecords: 5 } },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
      // The config is valid, so the process starts; the risk is named with the
      // measured ceiling instead of rejecting a legal document.
      const lines = reported.mock.calls.map(call => String(call[0])).join('\n')
      expect(lines).toContain('checkpoint-rate-risk')
      expect(lines).toContain('59,605')

      // the same process exposes the publisher counters the status
      // command reads, so `audit status` needs no in-process access.
      const snapshot = await (await fetch(`${gateway.base}/admin/api/status`)).json() as {
        audit?: {
          chainId?: string | null
          ledgerId?: string | null
          head?: { seq: number; hash: string } | null
          unanchored?: number | null
          lastUndurableHead?: unknown
          lastUndurableHeadReason?: string | null
          anchors?: { count: number; latest: unknown }
        }
      }
      expect(snapshot.audit?.chainId).toBe('default')
      expect(typeof snapshot.audit?.ledgerId).toBe('string')
      expect(snapshot.audit?.head?.seq).toBeGreaterThan(0)
      expect(typeof snapshot.audit?.unanchored).toBe('number')
      expect(snapshot.audit?.lastUndurableHead).toBeNull()
      expect(snapshot.audit?.lastUndurableHeadReason).toBe('none')
      expect(snapshot.audit?.anchors?.count).toBe(0)
    } finally {
      await gateway.dispose()
      reported.mockRestore()
    }
  }, 20_000)

  it('reports a disabled chain as never opened, not as verified', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config(directory, { audit: { enabled: false } }),
      configPath: configPathOf(directory),
    })
    try {
      const snapshot = await (await fetch(`${gateway.base}/admin/api/status`)).json() as { audit?: { verified?: boolean | null } }
      expect(snapshot.audit?.verified ?? null).toBeNull()
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('reports a ledger write failure instead of throwing it', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'ledger-is-a-directory')
    await mkdir(ledgerPath)
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const gateway = await startGateway({
      config: config(directory, { ledger: ledgerPath }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
      await gateway.dispose()
      expect(reported.mock.calls.some(call => String(call[0]).includes('write-failed'))).toBe(true)
    } finally {
      reported.mockRestore()
    }
  }, 20_000)
})

describe('the usage-shipping and console surfaces', () => {
  it('reports an unpriced catalog and a failed shipment without failing the gateway', async () => {
    const directory = await workspace()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stub = await startStub((_request, response) => {
      response.writeHead(500).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        pricing: { catalog: { enabled: false } },
        usageShip: { url: stub.base, token: 'cp-token' },
      }),
      configPath: configPathOf(directory),
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const body = JSON.parse(catalog.body) as { rateCard?: unknown; catalog?: unknown }
      // No rates and no catalog source: the report says so rather than inventing
      // a card, and the 500 from the control plane is reported, not thrown.
      expect(body.rateCard).toBeNull()
      expect(body.catalog).toBeNull()
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
      reported.mockRestore()
    }
    expect(stub.received.some(entry => entry.path === '/admin/usage')).toBe(true)
  }, 20_000)

  it('protects the admin API with the configured console key', async () => {
    const directory = await workspace()
    process.env.AIFUDOGS_CONSOLE_DIR = join(directory, 'console')
    const gateway = await startGateway({
      config: config(directory, { consoleKey: 'console-secret' }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/admin/api/status`)).status).toBe(401)
      const authorized = await fetch(`${gateway.base}/admin/api/status`, {
        headers: { authorization: 'Bearer console-secret' },
      })
      expect(authorized.status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the catalog refresh cadence', () => {
  it('loads the cache, starts an interval, and clears it on dispose', async () => {
    const directory = await workspace()
    const cachePath = join(directory, 'price-catalog.json')
    await writeFile(cachePath, '{}')
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stub = await startStub((_request, response) => {
      response.writeHead(500).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        pricing: { catalog: { url: stub.base, timeoutMs: 500, cachePath, refresh: 'interval', intervalSec: 120 } },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
      reported.mockRestore()
    }
    await expect(fetch(`${gateway.base}/healthz`)).rejects.toThrow()
  }, 20_000)
})

describe('the retry and failover dispatch', () => {
  it('cools the target with the provider retry-after and retries once', async () => {
    const directory = await workspace()
    const stub = await startChatStub((index, response) => {
      if (index !== 0) return false
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' })
      response.end(JSON.stringify({ error: { message: 'slow down' } }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'retry-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['retry-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
      expect(stub.received).toHaveLength(2)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('does not retry when the deployment opts out', async () => {
    const directory = await workspace()
    const stub = await startChatStub((_index, response) => {
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'slow down' } }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'no-retry-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['no-retry-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true }, retry: { enabled: false } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base)).status).toBe(429)
      expect(stub.received).toHaveLength(1)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('fails over to the next candidate when the first provider errors', async () => {
    const directory = await workspace()
    const failing = await startStub((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'upstream broke' } }))
      return true
    })
    const healthy = await startChatStub()
    const providers: ModelProvider[] = [
      { id: 'failing', protocol: 'openai', baseUrl: failing.base },
      { id: 'healthy', protocol: 'openai', baseUrl: healthy.base },
    ]
    // Same-model failover is the only failover: one model, two
    // providers, the failing one first in the admin order.
    const models: ModelDescriptor[] = [
      {
        id: 'chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'failing', weight: 10 },
          { provider: 'healthy', weight: 1 },
        ],
      },
    ]
    await registryFor(directory, ['chat'], ['failing', 'healthy'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true }, retry: { attempts: 2, classes: { 'rate-limited': { attempts: 1 } } } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      const response = await chat(gateway.base)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain('stub answer')
      expect(failing.received).toHaveLength(1)
      expect(healthy.received).toHaveLength(1)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the transitional shorthand', () => {
  it('sends the shorthand upstream credential named by apiKeyEnv', async () => {
    const directory = await workspace()
    process.env.AIFUDOGS_TEST_UPSTREAM_KEY = 'sk-shorthand'
    const stub = await startChatStub()
    // A registry file disables the transitional shorthand, so the file states
    // the endpoint and the credential reference the shorthand used to carry:
    // the property (the credential comes from the named environment variable)
    // is the same, and the model is now defined where every model is.
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: local',
      '    protocol: openai',
      `    baseUrl: ${stub.base}`,
      '    credentialRef: AIFUDOGS_TEST_UPSTREAM_KEY',
      'models:',
      '  - id: local-model',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: local',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: local-model',
      '',
    ].join('\n'))
    const gateway = await startGateway({
      config: config(directory, {
        egress: { allowPrivate: true },
        upstream: { baseUrl: stub.base, model: 'local-model', apiKeyEnv: 'AIFUDOGS_TEST_UPSTREAM_KEY' },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
      expect(stub.received[0]?.headers.authorization).toBe('Bearer sk-shorthand')
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the runServe banner', () => {
  it('names the dataDir-derived ledger and stops on a signal', async () => {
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
    const running = runServe({
      config: config(directory, { ledger: undefined }),
      configPath: configPathOf(directory),
    })
    try {
      const base = await listening
      expect(lines.some(line => line.includes(join(directory, 'usage.jsonl')))).toBe(true)
      expect((await fetch(`${base}/healthz`)).status).toBe(200)
      process.emit('SIGINT')
      await running
      await expect(fetch(`${base}/healthz`)).rejects.toThrow()
    } finally {
      process.emit('SIGINT')
      await running.catch(() => undefined)
      spy.mockRestore()
    }
  }, 30_000)

  it('advertises the Anthropic Messages endpoint and mounts it', async () => {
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
    const running = runServe({
      config: config(directory),
      configPath: configPathOf(directory),
    })
    try {
      const base = await listening
      // The route exists on every start, whichever wire dialect the registry
      // happens to serve, so the banner must name it beside the chat endpoint.
      expect(lines).toContain(`  messages     ${base}/v1/messages`)

      // A wrong method reaches the mounted route: admission refuses it with
      // `405` and `Allow` before reading a body or a credential. A missing
      // route would be `404`, which is exactly what the banner would then be
      // advertising.
      const wrongMethod = await fetch(`${base}/v1/messages`, { method: 'GET' })
      expect(wrongMethod.status).toBe(405)
      expect(wrongMethod.headers.get('allow')).toBe('POST')

      // The mock target has no `baseUrl`, so the request is a real refusal in
      // Anthropic's envelope rather than a fake success. Reaching this answer
      // proves admission, authorization and routing ran through the route.
      const refused = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({
          model: GROUP,
          max_tokens: 8,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      })
      expect(refused.status).toBe(404)
      await expect(refused.json()).resolves.toMatchObject({
        type: 'error',
        error: { type: 'not_found_error' },
      })

      process.emit('SIGINT')
      await running
    } finally {
      process.emit('SIGINT')
      await running.catch(() => undefined)
      spy.mockRestore()
    }
  }, 30_000)
})

describe('the built-in defaults on a serving gateway', () => {
  it('serves without a host or dataDir, defaulting the audit chain and its checkpoint', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: mock',
      '    protocol: openai',
      'models:',
      '  - id: priced-chat',
      '    capabilities: [chat]',
      '    pricing: { inputPer1k: 0.001, outputPer1k: 0.002 }',
      '    targets:',
      '      - provider: mock',
      'virtualModels:',
      '  - id: v_all',
      '    models:',
      '      - model: priced-chat',
      '',
    ].join('\n'))
    const anchors = join(directory, 'anchors.jsonl')
    const gateway = await startGateway({
      config: {
        port: 0,
        ledger: join(directory, 'usage.jsonl'),
        apiKeys: [fixtureKey({ roles: ['admin'] })],
        // No host and no dataDir: the listener and the state paths take the
        // built-in defaults, and every path that would write is explicit.
        guardrail: {},
        pricing: { contractDiscount: 0.9 },
        audit: {
          path: join(directory, 'audit.jsonl'),
          checkpoint: { unsigned: true, anchors },
        },
      },
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    expect((await readFile(anchors, 'utf8')).trim().length).toBeGreaterThan(0)
  }, 20_000)

  it('writes spans to the dataDir default when the section names no path', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: config(directory, { observability: { spans: {} } }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    expect((await readFile(join(directory, 'spans.jsonl'), 'utf8')).trim().length).toBeGreaterThan(0)
  }, 20_000)

  it('refreshes the catalog on the default interval when no period is named', async () => {
    const directory = await workspace()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const stub = await startStub((_request, response) => {
      response.writeHead(500).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, { pricing: { catalog: { url: stub.base, timeoutMs: 500, refresh: 'interval' } } }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
      reported.mockRestore()
    }
  }, 20_000)
})

describe('the export, shipping and replay branches', () => {
  it('exports a record without a checkpoint publisher', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/audit') return false
      response.writeHead(200).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        audit: { export: { driver: 'ndjson', url: `${stub.base}/audit`, batchSize: 1, intervalMs: 60_000 } },
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    const exported = await stub.waitFor('/audit')
    expect(exported.body.trim().length).toBeGreaterThan(0)
  }, 20_000)

  it('ships a usage row and the catalog report to a healthy control plane', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/usage' && request.path !== '/admin/runtime-report') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, { usageShip: { url: stub.base, token: 'cp-token' } }),
      configPath: configPathOf(directory),
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const report = JSON.parse(catalog.body) as { providers?: unknown; models?: unknown[] }
      // The console's Routing draft needs the endpoint facts; the built-in
      // mock has none, so it reports its id and protocol only.
      expect(report.providers).toEqual([{ id: 'mock', protocol: 'openai' }])
      expect(report.models?.length).toBeGreaterThan(0)
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
    const shipped = await stub.waitFor('/admin/usage')
    expect((JSON.parse(shipped.body) as { records?: unknown[] }).records?.length).toBeGreaterThan(0)
  }, 20_000)

  it('reports the declared registry source that owns each effective model price', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/runtime-report') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        usageShip: { enabled: false },
        pricing: {
          defaultSource: 'local-dev',
          sources: [{ id: 'local-dev', kind: 'registry', file: 'registry.yaml' }],
        },
      }),
      configPath: configPathOf(directory),
      models: [{
        id: 'mock-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'mock', weight: 1 }],
        priceSource: 'registry',
        pricing: { inputPer1k: 0.001, outputPer1k: 0.002 },
      }],
      catalogTarget: { url: stub.base, token: 'cp-token' },
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const report = JSON.parse(catalog.body) as { models: Array<Record<string, unknown>> }
      expect(report.models).toEqual([
        expect.objectContaining({ id: 'mock-chat', priceSource: 'registry', priceSourceId: 'local-dev' }),
      ])
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('reports a catalog owner when only a later model target is priced', async () => {
    const directory = await workspace()
    const providers: ModelProvider[] = [
      { id: 'unpriced', protocol: 'openai' },
      { id: 'priced', protocol: 'openai' },
    ]
    await registryFor(directory, ['mock-chat'], providers.map(provider => provider.id))
    const prices = [{
      id: 'priced',
      models: [{ id: 'priced-sku', prices: { input_mtok: 1, output_mtok: 2 } }],
    }]
    await writeFile(join(directory, 'prices.json'), JSON.stringify(prices))
    // The selected file source starts from its last-known-good cache, so the
    // report is deterministic without a background refresh racing the listener.
    await writeFile(join(directory, 'prices-cache.json'), JSON.stringify({
      source: 'contract-catalog',
      fetchedAt: '2026-11-30T00:00:00.000Z',
      data: prices,
    }))
    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/runtime-report') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, {
        usageShip: { enabled: false },
        pricing: {
          defaultSource: 'contract-catalog',
          sources: [{
            id: 'contract-catalog',
            kind: 'file',
            file: 'prices.json',
            cachePath: join(directory, 'prices-cache.json'),
          }],
        },
      }),
      configPath: configPathOf(directory),
      models: [{
        id: 'mock-chat',
        capabilities: ['chat'],
        targets: [
          { provider: 'unpriced', model: 'unpriced-sku', weight: 1 },
          { provider: 'priced', model: 'priced-sku', weight: 1 },
        ],
      }],
      providers,
      catalogTarget: { url: stub.base, token: 'cp-token' },
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const report = JSON.parse(catalog.body) as {
        models: Array<Record<string, unknown>>
        rateCard?: { skus?: Record<string, unknown> }
      }
      expect(report.rateCard?.skus).toHaveProperty('priced:priced-sku:-:-:text')
      expect(report.rateCard?.skus).not.toHaveProperty('unpriced:unpriced-sku:-:-:text')
      expect(report.models).toEqual([
        expect.objectContaining({ id: 'mock-chat', priceSourceId: 'contract-catalog' }),
      ])
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('reports the catalog with usage shipping disabled when an embedded target is supplied', async () => {
    const directory = await workspace()
    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/runtime-report') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, { usageShip: { enabled: false } }),
      configPath: configPathOf(directory),
      catalogTarget: { url: stub.base, token: 'cp-token' },
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const report = JSON.parse(catalog.body) as { plugins?: readonly unknown[]; generatedAt?: string }
      expect(report.generatedAt).toBeTypeOf('string')
      expect(Array.isArray(report.plugins)).toBe(true)
      // Usage replication stays off: no /admin/usage call is expected.
      expect(stub.received.some(entry => entry.path === '/admin/usage')).toBe(false)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('replays a long ledger in batches and reports the count', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const rows = Array.from({ length: 500 }, (_value, index) => JSON.stringify({ requestId: `r-${index}` }))
    await writeFile(ledgerPath, `${rows.join('\n')}\n`)
    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/usage') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const lines: string[] = []
    let replay: (line: string) => void = () => undefined
    const replayed = new Promise<string>((resolve) => { replay = resolve })
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ')
      lines.push(text)
      if (text.includes('"event":"replayed"')) replay(text)
    })
    const gateway = await startGateway({
      config: config(directory, { usageShip: { url: stub.base, token: 'cp-token' } }),
      configPath: configPathOf(directory),
    })
    try {
      const line = await replayed
      expect(JSON.parse(line)).toMatchObject({ type: 'usage-ship', event: 'replayed', rows: 500 })
      expect(stub.received.some(entry => entry.path === '/admin/usage')).toBe(true)
    } finally {
      await gateway.dispose()
      spy.mockRestore()
    }
  }, 20_000)

  it('retries a rate limit that names no retry-after', async () => {
    const directory = await workspace()
    const stub = await startChatStub((index, response) => {
      if (index !== 0) return false
      response.writeHead(429, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'slow down' } }))
      return true
    })
    const providers: ModelProvider[] = [{ id: 'stub', protocol: 'openai', baseUrl: stub.base }]
    const models: ModelDescriptor[] = [{ id: 'retry-chat', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] }]
    await registryFor(directory, ['retry-chat'], ['stub'])
    const gateway = await startGateway({
      config: config(directory, { egress: { allowPrivate: true } }),
      configPath: configPathOf(directory),
      models,
      providers,
    })
    try {
      expect((await chat(gateway.base)).status).toBe(200)
      expect(stub.received).toHaveLength(2)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('the identity and chain preconditions', () => {
  it('refuses to start with no credential family at all', async () => {
    const directory = await workspace()
    const error = await failure({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: directory,
        ledger: join(directory, 'usage.jsonl'),
        audit: { enabled: false },
      },
      configPath: configPathOf(directory),
    })
    expect(error.diagnostic.stage).toBe('identity')
    expect(error.diagnostic.cause).toBe('the gateway has no identity configured')
  }, 20_000)

  it('resumes a chain whose every record verifies', async () => {
    const directory = await workspace()
    const chainPath = join(directory, 'audit.jsonl')
    const first = await startGateway({ config: config(directory, { audit: { path: chainPath } }), configPath: configPathOf(directory) })
    try {
      expect((await chat(first.base)).status).toBe(200)
    } finally {
      await first.dispose()
    }

    // The same chain, verified on the next start: a valid head is resumed, not
    // treated as a tampered one.
    const second = await startGateway({ config: config(directory, { audit: { path: chainPath } }), configPath: configPathOf(directory) })
    try {
      expect((await fetch(`${second.base}/healthz`)).status).toBe(200)
      const snapshot = await (await fetch(`${second.base}/admin/api/status`)).json() as { audit?: { verified?: boolean | null } }
      expect(snapshot.audit?.verified).toBe(true)
    } finally {
      await second.dispose()
    }
  }, 20_000)
})

describe('the operator rule pack at the request path', () => {
  /**
   * The loader is unit-tested; this proves the composition root actually hands
   * the compiled pack to every guardrail surface. A rule file that is read but
   * never wired would pass every other test and protect nothing.
   */
  it('blocks a request matched by a detector the rule file added', async () => {
    const directory = await workspace()
    await writeFile(join(directory, 'guardrail.rules.yaml'), [
      'schema: aifudogs.guardrail-rules/v1',
      'rules:',
      '  - id: credentials.employee-number',
      '    category: credentials',
      '    description: An internal employee number.',
      "    pattern: '\\bEMP-\\d{6}\\b'",
      '    dataClass: restricted',
      '',
    ].join('\n'))
    const gateway = await startGateway({
      config: config(directory, {
        guardrail: {
          mode: 'monitor',
          categories: { credentials: 'block' },
          rules: { file: 'guardrail.rules.yaml' },
        },
      }),
      configPath: configPathOf(directory),
    })
    try {
      const blocked = await chat(gateway.base, {
        messages: [{ role: 'user', content: 'badge EMP-123456' }],
      })
      expect(blocked.status).toBe(403)
      // A payload the pack does not match is unaffected.
      expect((await chat(gateway.base)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)
})

describe('bundle-mode startup ordering', () => {
  it('binds with budgets enabled before the priceCatalog section arrives', async () => {
    const directory = await workspace()
    // The registry serves a model with no price: the node-local catalog gate
    // would refuse, but in bundle mode the card arrives with the envelope.
    await registryFor(directory, ['mock-chat'], ['mock'])
    const adminToken = 'budget-boot-admin'
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        host: '127.0.0.1',
        controlPlane: { host: '127.0.0.1', port: 0, org: 'dev', adminToken },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    const kid = control.configBundleKid ?? 'gateway-config-dev'
    const gateway = await startGateway({
      config: config(directory, {
        deployEnv: 'dev',
        instanceId: 'budget-boot-instance',
        budgets: { enabled: true },
        controlPlane: { config: { kid, publicKeys: { [kid]: control.configBundlePublicKey ?? '' } } },
        gatewayBundle: {
          url: `${control.base}/admin/gateway-bundle/stream`,
          token: adminToken,
          cachePath: join(directory, 'gateway-config.bundle.json'),
        } as NonNullable<CliConfig['gatewayBundle']>,
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 30_000)

  it('reports the source carried by a published bundle priceCatalog section', async () => {
    const directory = await workspace()
    const adminToken = 'bundle-price-admin'
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        host: '127.0.0.1',
        pricing: {
          defaultSource: 'bundle-catalog',
          sources: [{ id: 'bundle-catalog', kind: 'file', file: 'prices.json' }],
        },
        controlPlane: { host: '127.0.0.1', port: 0, org: 'dev', adminToken },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    const kid = control.configBundleKid ?? 'gateway-config-dev'
    const overrides: Partial<CliConfig> = {
      deployEnv: 'dev',
      instanceId: 'bundle-price-instance',
      usageShip: { enabled: false },
      pricing: { catalog: { enabled: false } },
      controlPlane: { config: { kid, publicKeys: { [kid]: control.configBundlePublicKey ?? '' } } },
      gatewayBundle: {
        url: `${control.base}/admin/gateway-bundle/stream`,
        token: adminToken,
        cachePath: join(directory, 'gateway-config.bundle.json'),
      } as NonNullable<CliConfig['gatewayBundle']>,
    }
    // The first dev bundle has no priceCatalog. Install it once so the later
    // published revision can resolve its unchanged sections from the LKG.
    const baseline = await startGateway({
      config: config(directory, overrides),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${baseline.base}/healthz`)).status).toBe(200)
    } finally {
      await baseline.dispose()
    }

    const headers = {
      authorization: `Bearer ${adminToken}`,
      'content-type': 'application/json',
    }
    const draft = await fetch(`${control.base}/admin/api/admin/price-catalog/draft`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        items: [{
          sku: 'mock:mock-chat:-:-:text',
          modelId: 'mock-chat',
          billingCurrency: 'USD',
          lists: {
            USD: { currency: 'USD', origin: 'manual', sourceId: 'bundle-catalog', rates: { input: 1, output: 2 } },
          },
        }],
      }),
    })
    expect(draft.status).toBe(200)
    const published = await fetch(`${control.base}/admin/api/admin/price-catalog/publish`, {
      method: 'POST',
      headers,
      body: '{}',
    })
    expect(published.status).toBe(200)

    const stub = await startStub((request, response) => {
      if (request.path !== '/admin/runtime-report') return false
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return true
    })
    const gateway = await startGateway({
      config: config(directory, overrides),
      configPath: configPathOf(directory),
      catalogTarget: { url: stub.base, token: 'cp-token' },
    })
    try {
      const catalog = await stub.waitFor('/admin/runtime-report')
      const report = JSON.parse(catalog.body) as {
        models: Array<Record<string, unknown>>
        rateCard?: { skus?: Record<string, unknown> }
      }
      expect(report.rateCard?.skus).toHaveProperty('mock:mock-chat:-:-:text')
      expect(report.models).toEqual([
        expect.objectContaining({ id: 'mock-chat', priceSourceId: 'bundle-catalog' }),
      ])
    } finally {
      await gateway.dispose()
    }
  }, 30_000)
})

describe('the staged deploymentConfig lifecycle', () => {
  it('clears the staged file only after a successful bundle-mode bind', async () => {
    const directory = await workspace()
    const adminToken = 'staged-admin'
    const control = await startControlPlane({
      config: {
        deployEnv: 'dev',
        dataDir: directory,
        host: '127.0.0.1',
        controlPlane: { host: '127.0.0.1', port: 0, org: 'dev', adminToken, signingSecret: 'staged-hmac-secret' },
      },
      configPath: join(directory, 'control.config.yaml'),
    })
    cleanup.push(() => control.dispose())
    const kid = control.configBundleKid ?? 'gateway-config-dev'
    const stagedPath = join(directory, STAGED_DEPLOYMENT_CONFIG)
    await writeFile(stagedPath, `${JSON.stringify({
      maxAttempts: 5,
      trustedProxies: ['127.0.0.1'],
      cache: { exposePlanHeader: false },
    })}\n`)
    const gatewayBundle = {
      url: `${control.base}/admin/gateway-bundle/stream`,
      token: adminToken,
      cachePath: join(directory, 'gateway-config.bundle.json'),
    }
    const gateway = await startGateway({
      config: config(directory, {
        deployEnv: 'dev',
        // The fleet identity is a bootstrap fact, not a bundle one.
        instanceId: 'staged-instance',
        // The verification pin is a control-plane fact; `gatewayBundle` has no
        // pin of its own in the six-key schema.
        controlPlane: {
          config: { kid, publicKeys: { [kid]: control.configBundlePublicKey ?? '' } },
        },
        gatewayBundle: gatewayBundle as NonNullable<CliConfig['gatewayBundle']>,
      }),
      configPath: configPathOf(directory),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
      // Applied once: the marker is gone after the listener is up.
      expect(existsSync(stagedPath)).toBe(false)
    } finally {
      await gateway.dispose()
    }
  }, 30_000)

  it('keeps node-local usage shipping transport when the staged section repeats its switch', async () => {
    const directory = await workspace()
    await writeFile(join(directory, STAGED_DEPLOYMENT_CONFIG), `${JSON.stringify({ usageShip: { enabled: true } })}\n`)
    const gateway = await startGateway({
      config: config(directory, {
        usageShip: { enabled: true, url: 'http://127.0.0.1:1/admin/api', token: 'shipping-token' },
      }),
      configPath: configPathOf(directory),
    })
    try {
      // The staged managed `usageShip` keeps only the switch/bounds; the URL
      // and token stay node-local. Replacing the object dropped them and the
      // next bind failed with "usage shipping needs the control-plane API URL".
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  })

  it('stages a managed scalar and list without treating them as blocks', async () => {
    const directory = await workspace()
    const stagedPath = join(directory, STAGED_DEPLOYMENT_CONFIG)
    // `maxAttempts` is an integer and `trustedProxies` a list; both are managed
    // `deploymentConfig` facts, not blocks. A block-only reader refused the
    // document our own control plane stages.
    await writeFile(stagedPath, `${JSON.stringify({
      maxAttempts: 7,
      trustedProxies: ['127.0.0.1'],
      cache: { exposePlanHeader: false },
    })}\n`)
    const gateway = await startGateway({ config: config(directory), configPath: configPathOf(directory) })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
    } finally {
      await gateway.dispose()
    }
  }, 20_000)

  it('refuses a scalar on a managed block key, naming the key', async () => {
    const directory = await workspace()
    await writeFile(join(directory, STAGED_DEPLOYMENT_CONFIG), `${JSON.stringify({ cache: 'off' })}\n`)
    const error = await failure({ config: config(directory), configPath: configPathOf(directory) })
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain('cache (must be an object)')
  }, 20_000)

  it('refuses a malformed managed scalar', async () => {
    const directory = await workspace()
    await writeFile(join(directory, STAGED_DEPLOYMENT_CONFIG), `${JSON.stringify({ maxAttempts: 'many' })}\n`)
    const error = await failure({ config: config(directory), configPath: configPathOf(directory) })
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain('maxAttempts (must be a non-negative integer)')
  }, 20_000)

  it('refuses a malformed staged guardrail with a named startup diagnostic', async () => {
    const directory = await workspace()
    await writeFile(join(directory, STAGED_DEPLOYMENT_CONFIG), `${JSON.stringify({ guardrail: { mode: 'redact' } })}\n`)
    const error = await failure({ config: config(directory), configPath: configPathOf(directory) })
    expect(error.diagnostic.stage).toBe('config')
    expect(error.diagnostic.cause).toContain('staged deploymentConfig')
    expect(error.diagnostic.cause).toContain('guardrail')
  }, 20_000)
})

describe('the embedded egress search', () => {
  it('serves the data plane chain to the control plane console', async () => {
    const directory = await workspace()
    const previous = process.env.AIFUDOGS_CONTROL_ADMIN_KEY
    process.env.AIFUDOGS_CONTROL_ADMIN_KEY = 'sk-test-control'
    let dataBase = ''
    let controlBase = ''
    let announce: () => void = () => undefined
    const ready = new Promise<void>((resolve) => { announce = resolve })
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      const text = args.map(String).join(' ')
      const data = /aifudogs gateway on (http:\/\/127\.0\.0\.1:\d+)/.exec(text)
      if (data !== null) dataBase = data[1]!
      const control = /aifudogs control plane on (http:\/\/127\.0\.0\.1:\d+)/.exec(text)
      if (control !== null) controlBase = control[1]!
      if (dataBase.length > 0 && controlBase.length > 0) announce()
    })
    // The console's organization is the data-plane tenant the key carries;
    // the control plane refuses another organization's rows (usage shipping
    // enforces the same rule).
    const running = runServe({
      config: config(directory, {
        // The tenant is `accessPolicy.org` now; `controlPlane.org` is removed.
        accessPolicy: { authority: 'control-db', org: 'dev' },
        controlPlane: { port: 0 },
      }),
      configPath: configPathOf(directory),
    })
    try {
      await ready
      const chat = await fetch(`${dataBase}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({
          model: GROUP,
          messages: [{ role: 'user', content: 'email me at alice@example.com' }],
        }),
      })
      expect(chat.status).toBe(200)

      // The audit phase runs at the end of the request pipeline; the console's
      // search must see the row the chain appended, not a copy held elsewhere.
      const auth = { authorization: 'Bearer sk-test-control' }
      let page: { matched: number; entries: Array<{ seq: number; requestId: string; guardrail: { mode: string } }> } = {
        matched: 0,
        entries: [],
      }
      for (let attempt = 0; attempt < 40 && page.matched === 0; attempt++) {
        const response = await fetch(`${controlBase}/admin/api/admin/egress`, { headers: auth })
        expect(response.status).toBe(200)
        page = await response.json() as typeof page
        if (page.matched === 0) await new Promise(resolve => setTimeout(resolve, 50))
      }
      expect(page.matched).toBe(1)
      // The default policy observes; the row is evidence, not a refusal.
      expect(page.entries[0]?.guardrail.mode).toBe('monitor')

      const detail = await fetch(`${controlBase}/admin/api/admin/egress/${page.entries[0]!.seq}`, { headers: auth })
      expect(detail.status).toBe(200)
      expect(await detail.json()).toMatchObject({
        record: { event: { requestId: page.entries[0]!.requestId } },
      })
    } finally {
      process.emit('SIGINT')
      await running.catch(() => undefined)
      spy.mockRestore()
      if (previous === undefined) delete process.env.AIFUDOGS_CONTROL_ADMIN_KEY
      else process.env.AIFUDOGS_CONTROL_ADMIN_KEY = previous
    }
  }, 30_000)
})
