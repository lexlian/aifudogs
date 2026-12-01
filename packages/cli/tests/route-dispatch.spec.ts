// SPDX-License-Identifier: Apache-2.0
/**
 * The resolved route drives the endpoint, and a tier name resolves (D68/D71).
 *
 * Two properties are asserted over the real HTTP path, because both are
 * properties of what leaves the gateway:
 *
 * - a tier name is resolved by the registry to its **first ordered** candidate,
 *   and the endpoint that answers is that candidate's provider;
 * - an exact model id is unchanged, and two models on two providers each reach
 *   their own endpoint — the LiteLLM #36619 regression.
 *
 * The provider stubs are in-process `http` servers, so the assertions are about
 * the URL, the model id and the headers actually sent rather than about a
 * mocked dispatcher.
 */

import { createServer } from 'node:http'
import type { IncomingHttpHeaders, Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../src/serve.ts'
import type { CliConfig } from '../src/config.ts'

/** The development key the suite authenticates with. */
const API_KEY = 'sk-gw-route-dispatch'

/** The credential reference the provider declares and the stub expects. */
const CREDENTIAL_REF = 'AIFUDOGS_TEST_ROUTE_KEY'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  delete process.env[CREDENTIAL_REF]
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** One received upstream call. */
interface Received {
  readonly model?: string
  readonly headers: IncomingHttpHeaders
}

/** One stub upstream, labelled so the caller can prove which endpoint answered. */
interface Stub {
  readonly baseUrl: string
  readonly received: Received[]
}

/**
 * Start a deterministic OpenAI-compatible stub.
 * @param label - the marker the streamed content carries.
 * @returns the stub's base URL and the calls it received.
 */
async function startStub(label: string): Promise<Stub> {
  const received: Received[] = []
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const parsed = JSON.parse(body === '' ? '{}' : body) as { model?: string }
      received.push({
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        headers: request.headers,
      })
      // The gateway always asks the provider for a stream; the HTTP surface
      // buffers it for a non-streaming client.
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const id = `chatcmpl-${label}`
      response.write(`data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { role: 'assistant', content: `${label} answer` } }],
      })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id,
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
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, received }
}

/** A workspace the suite removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-route-dispatch-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/**
 * Write the registry the deployment reads: the injected ids, and `v_all`
 * over them so the fixture key's entitlement resolves.
 * @param directory - the deployment directory.
 * @param modelIds - the model ids the test serves.
 * @param providerIds - the providers the file declares.
 */
async function registryFor(
  directory: string,
  modelIds: readonly string[],
  providerIds: readonly string[],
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
    '  - id: v_all',
    '    models:',
    ...modelIds.map(id => `      - model: ${id}`),
    '',
  ].join('\n'))
}

/** The minimum a gateway needs to serve. */
function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    // The key's authority is its entitlement, not its role.
    apiKeys: [{
      key: API_KEY,
      tenant: 'dev',
      roles: ['admin'],
      virtualModels: ['v_all'],
      operations: ['chat:complete', 'models:list'],
    }],
    egress: { allowPrivate: true },
  }
}

/** One non-streamed chat request. */
async function chat(base: string, model: string): Promise<{ response: Response; text: string }> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
  return { response, text: await response.text() }
}

describe('the registry drives dispatch (D68)', () => {
  it('sends a model address to its own provider, and a virtual-model address follows the admin order', async () => {
    const directory = await workspace()
    const heavy = await startStub('heavy')
    const light = await startStub('light')
    const providers: ModelProvider[] = [
      { id: 'heavy', protocol: 'openai', baseUrl: heavy.baseUrl },
      { id: 'light', protocol: 'openai', baseUrl: light.baseUrl },
    ]
    const models: ModelDescriptor[] = [
      {
        id: 'fast-heavy',
        capabilities: ['chat'],
        tiers: ['fast'],
        targets: [{ provider: 'heavy', model: 'heavy-upstream', weight: 10 }],
      },
      {
        id: 'fast-light',
        capabilities: ['chat'],
        tiers: ['fast'],
        targets: [{ provider: 'light', model: 'light-upstream', weight: 1 }],
      },
    ]
    // The VM's entry order is the ring's admin order, so the light model comes
    // first here and the VM call starts there.
    await registryFor(directory, ['fast-light', 'fast-heavy'], ['heavy', 'light'])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    // The provider form pins one pair: the registry no longer orders across
    // models (a tier is not callable, v2 §2), so each address reaches its own
    // endpoint and its own upstream model.
    const heavyOne = await chat(gateway.base, 'heavy/fast-heavy')
    expect(heavyOne.response.status).toBe(200)
    expect(heavyOne.text).toContain('heavy answer')
    expect(heavyOne.response.headers.get('x-gateway-model-resolved')).toBe('heavy-upstream')
    expect(heavyOne.response.headers.get('x-gateway-route-reason')).toBe('registry:heavy/fast-heavy')
    expect(heavy.received.map(call => call.model)).toEqual(['heavy-upstream'])
    expect(light.received).toEqual([])

    // The VM form names the set, not a member: `v_all` is the address, and its
    // ring starts at the VM's first eligible model — `fast-light` here, whose
    // provider is `light`. The weight does not move it.
    const lightOne = await chat(gateway.base, 'v_all')
    expect(lightOne.response.status).toBe(200)
    expect(lightOne.text).toContain('light answer')
    expect(lightOne.response.headers.get('x-gateway-model-resolved')).toBe('light-upstream')
    expect(lightOne.response.headers.get('x-gateway-route-reason')).toBe('registry:v_all')
    expect(light.received.map(call => call.model)).toEqual(['light-upstream'])
    expect(heavy.received.map(call => call.model)).toEqual(['heavy-upstream'])
  }, 20_000)

  it('refuses a bare model id or tier name, and serves the same id through its provider', async () => {
    const directory = await workspace()
    const named = await startStub('named')
    const tiered = await startStub('tiered')
    const providers: ModelProvider[] = [
      { id: 'named', protocol: 'openai', baseUrl: named.baseUrl },
      { id: 'tiered', protocol: 'openai', baseUrl: tiered.baseUrl },
    ]
    const models: ModelDescriptor[] = [
      {
        id: 'fast',
        capabilities: ['chat'],
        targets: [{ provider: 'named', model: 'named-upstream', weight: 1 }],
      },
      {
        id: 'member',
        capabilities: ['chat'],
        tiers: ['fast'],
        targets: [{ provider: 'tiered', model: 'tiered-upstream', weight: 99 }],
      },
    ]
    await registryFor(directory, ['fast', 'member'], ['named', 'tiered'])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    // A bare id is not an address, even when a model of that name exists: a
    // one-segment token resolves in the virtual-model namespace only.
    const bare = await chat(gateway.base, 'fast')
    expect(bare.response.status).toBe(404)
    // One 404 body for every discovery miss: it echoes the caller's
    // text and says nothing else about the catalogue.
    expect(JSON.parse(bare.text)).toMatchObject({ error: { code: 'not_found', details: { model: 'fast' } } })
    expect(named.received).toEqual([])
    expect(tiered.received).toEqual([])

    // The same model through its provider is callable, and it resolves to the
    // provider that serves it — not to the tier member with the larger weight.
    const answer = await chat(gateway.base, 'named/fast')
    expect(answer.response.status).toBe(200)
    expect(answer.text).toContain('named answer')
    expect(named.received.map(call => call.model)).toEqual(['named-upstream'])
    expect(tiered.received).toEqual([])
  }, 20_000)

  it('answers an unknown name with a structured 404', async () => {
    const directory = await workspace()
    const stub = await startStub('only')
    const providers: ModelProvider[] = [{ id: 'only', protocol: 'openai', baseUrl: stub.baseUrl }]
    const models: ModelDescriptor[] = [{
      id: 'only-chat',
      capabilities: ['chat'],
      tiers: ['fast'],
      targets: [{ provider: 'only', weight: 1 }],
    }]
    await registryFor(directory, ['only-chat'], ['only'])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const answer = await chat(gateway.base, 'no-such-tier')
    expect(answer.response.status).toBe(404)
    const body = JSON.parse(answer.text) as { error?: { code?: string; message?: string } }
    expect(body.error?.code).toBe('not_found')
    expect(body.error?.message).toContain('no-such-tier')
    expect(stub.received).toEqual([])
  }, 20_000)

  it('sends the selected provider credential and headers, never another provider\'s', async () => {
    process.env[CREDENTIAL_REF] = 'sk-provider-secret'
    const directory = await workspace()
    const credentialed = await startStub('credentialed')
    const plain = await startStub('plain')
    const providers: ModelProvider[] = [
      {
        id: 'credentialed',
        protocol: 'openai',
        baseUrl: credentialed.baseUrl,
        credentialRef: CREDENTIAL_REF,
        headers: { 'x-provider': 'credentialed' },
      },
      { id: 'plain', protocol: 'openai', baseUrl: plain.baseUrl },
    ]
    const models: ModelDescriptor[] = [
      {
        id: 'secret-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'credentialed', model: 'secret-upstream', weight: 1 }],
      },
      {
        id: 'plain-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'plain', model: 'plain-upstream', weight: 1 }],
      },
    ]
    await registryFor(directory, ['secret-chat', 'plain-chat'], ['credentialed', 'plain'])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const secret = await chat(gateway.base, 'credentialed/secret-chat')
    expect(secret.response.status).toBe(200)
    const [first] = credentialed.received
    expect(first?.headers.authorization).toBe('Bearer sk-provider-secret')
    expect(first?.headers['x-provider']).toBe('credentialed')

    // A local route with no reference sends no authorization at all; the
    // credential of another provider is never reused.
    const local = await chat(gateway.base, 'plain/plain-chat')
    expect(local.response.status).toBe(200)
    expect(plain.received[0]?.headers.authorization).toBeUndefined()
    expect(plain.received[0]?.headers['x-provider']).toBeUndefined()
    expect(credentialed.received.map(call => call.model)).toEqual(['secret-upstream'])
  }, 20_000)
})
