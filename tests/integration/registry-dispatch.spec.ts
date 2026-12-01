// SPDX-License-Identifier: Apache-2.0
/**
 * The route decides the endpoint (D68/D71).
 *
 * Two models on two providers must each reach **their own** endpoint. This is
 * the regression the design survey recorded as LiteLLM issue #36619: a
 * dispatcher built from "the first configuration entry with an upstream" sends
 * a routed model to the wrong `api_base`, so whether routing works depends on
 * configuration order.
 *
 * Two real stubs and a real `aifudogs serve` process are used rather than a
 * mocked dispatcher, because the property under test is the body and the URL
 * that leave the gateway.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/** The development key the suite authenticates with. */
const API_KEY = 'sk-gw-registry-dispatch'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** One stub upstream; it records the model id each request names. */
interface Stub {
  readonly baseUrl: string
  readonly models: string[]
  readonly requests: number
}

/**
 * Start a deterministic OpenAI-compatible stub.
 * @param label - the marker the streamed text carries, so the caller can prove
 *   which endpoint answered.
 * @returns the stub's base URL and the model ids it was asked for.
 */
async function startStub(label: string, options: { readonly firstStatus?: number; readonly healthStatus?: number } = {}): Promise<Stub> {
  const models: string[] = []
  let requests = 0
  const server: Server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(options.healthStatus ?? 404).end()
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      requests += 1
      const body = Buffer.concat(chunks).toString('utf8')
      const parsed = JSON.parse(body === '' ? '{}' : body) as { model?: string }
      if (parsed.model !== undefined) models.push(parsed.model)
      if (options.firstStatus !== undefined && requests === 1) {
        response.writeHead(options.firstStatus, {
          'content-type': 'application/json',
          ...(options.firstStatus === 429 ? { 'retry-after': '60' } : {}),
        })
        response.end(JSON.stringify({ error: { message: `${label} is cooling` } }))
        return
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const frame = (delta: unknown): string => `data: ${JSON.stringify({
        id: `chatcmpl-${label}`,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta }],
      })}\n\n`
      response.write(frame({ content: `${label} ` }))
      response.write(`data: ${JSON.stringify({
        id: `chatcmpl-${label}`,
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, models, get requests() { return requests } }
}

/** A workspace the suite removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-registry-dispatch-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** The minimum a gateway needs to serve. */
function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'dev', })],
    egress: { allowPrivate: true },
  }
}

/** One non-streamed chat request; returns the response and its body. */
async function chat(base: string, model: string): Promise<{
  readonly response: Response
  readonly text: string
}> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  })
  return { response, text: await response.text() }
}

describe('the resolved route drives the endpoint (D68/D71)', () => {
  it('sends two models on two providers to their own endpoints', async () => {
    const directory = await workspace()
    const left = await startStub('left')
    const right = await startStub('right')
    const providers: ModelProvider[] = [
      { id: 'left', protocol: 'openai', baseUrl: left.baseUrl },
      { id: 'right', protocol: 'openai', baseUrl: right.baseUrl },
    ]
    const models: ModelDescriptor[] = [
      {
        id: 'left-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'left', model: 'left-upstream', weight: 1 }],
      },
      {
        id: 'right-chat',
        capabilities: ['chat'],
        targets: [{ provider: 'right', model: 'right-upstream', weight: 1 }],
      },
    ]
    await writeIntegrationRegistry(directory, ['left-chat', 'right-chat'], [{ id: 'left' }, { id: 'right' }])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    // One provider each: the provider form pins the pair the test means.
    const leftAnswer = await chat(gateway.base, 'left/left-chat')
    expect(leftAnswer.response.status).toBe(200)
    expect(leftAnswer.text).toContain('left')
    const rightAnswer = await chat(gateway.base, 'right/right-chat')
    expect(rightAnswer.response.status).toBe(200)
    expect(rightAnswer.text).toContain('right')

    // Each stub saw exactly its own target's upstream model id, and the
    // attribution header names the model that actually ran.
    expect(left.models).toEqual(['left-upstream'])
    expect(right.models).toEqual(['right-upstream'])
    expect(leftAnswer.response.headers.get('x-gateway-model-resolved')).toBe('left-upstream')
    expect(rightAnswer.response.headers.get('x-gateway-model-resolved')).toBe('right-upstream')
    expect(leftAnswer.response.headers.get('x-gateway-route-reason')).toBe('registry:left/left-chat')
    expect(rightAnswer.response.headers.get('x-gateway-route-reason')).toBe('registry:right/right-chat')
  }, 20_000)

  it('follows the VM admin order, not the target weight, when one model has two deployments', async () => {
    const directory = await workspace()
    const light = await startStub('light')
    const heavy = await startStub('heavy')
    const providers: ModelProvider[] = [
      { id: 'light', protocol: 'openai', baseUrl: light.baseUrl },
      { id: 'heavy', protocol: 'openai', baseUrl: heavy.baseUrl },
    ]
    const models: ModelDescriptor[] = [{
      id: 'chat',
      capabilities: ['chat'],
      targets: [
        { provider: 'light', weight: 1 },
        { provider: 'heavy', weight: 5, model: 'heavy-upstream' },
      ],
    }]
    // The VM is the admin order: it names `light` first even though `heavy`
    // carries the larger weight (v3 §5.1 — weight no longer reorders; only the
    // admin's list does, and the strategy rotates models, not providers).
    await writeFile(join(directory, 'registry.yaml'), [
      'version: 1',
      'providers:',
      '  - id: light',
      '    protocol: openai',
      '  - id: heavy',
      '    protocol: openai',
      'models:',
      '  - id: chat',
      '    capabilities: [chat]',
      '    targets:',
      '      - provider: light',
      '      - provider: heavy',
      'virtualModels:',
      '  - id: grp_all',
      '    models:',
      '      - model: chat',
      '        providers: [light, heavy]',
      '',
    ].join('\n'))
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const answer = await chat(gateway.base, 'grp_all')
    expect(answer.response.status).toBe(200)
    expect(answer.text).toContain('light')
    expect(light.models).toEqual(['chat'])
    expect(heavy.models).toEqual([])
    expect(answer.response.headers.get('x-gateway-model-resolved')).toBe('chat')
  }, 20_000)

  it('cools a rate-limited target so the next request avoids it', async () => {
    const directory = await workspace()
    const hot = await startStub('hot', { firstStatus: 429 })
    const healthy = await startStub('healthy')
    const providers: ModelProvider[] = [
      { id: 'hot', protocol: 'openai', baseUrl: hot.baseUrl },
      { id: 'healthy', protocol: 'openai', baseUrl: healthy.baseUrl },
    ]
    const models: ModelDescriptor[] = [{
      id: 'chat',
      capabilities: ['chat'],
      targets: [
        { provider: 'hot', model: 'hot-chat', weight: 10 },
        { provider: 'healthy', model: 'healthy-chat', weight: 1 },
      ],
    }]
    await writeIntegrationRegistry(directory, ['chat'], [{ id: 'hot' }, { id: 'healthy' }])
    const gateway = await startGateway({
      config: {
        ...config(directory),
        retry: { attempts: 0, classes: { 'rate-limited': { attempts: 0 } } },
      },
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const limited = await chat(gateway.base, 'grp_all')
    expect(limited.response.status).toBe(429)
    expect(hot.requests).toBe(1)
    const recovered = await chat(gateway.base, 'grp_all')
    expect(recovered.response.status).toBe(200)
    expect(healthy.requests).toBe(1)
    expect(recovered.response.headers.get('x-gateway-model-resolved')).toBe('healthy-chat')
  }, 20_000)

  it('reports a loading provider and routes around it', async () => {
    const directory = await workspace()
    const loading = await startStub('loading', { healthStatus: 503 })
    const ready = await startStub('ready', { healthStatus: 200 })
    const providers: ModelProvider[] = [
      { id: 'loading', protocol: 'openai', baseUrl: loading.baseUrl, probe: { enabled: true, required: false } },
      { id: 'ready', protocol: 'openai', baseUrl: ready.baseUrl, probe: { enabled: true, required: false } },
    ]
    const models: ModelDescriptor[] = [{
      id: 'chat',
      capabilities: ['chat'],
      targets: [
        { provider: 'loading', model: 'loading-chat', weight: 10 },
        { provider: 'ready', model: 'ready-chat', weight: 1 },
      ],
    }]
    await writeIntegrationRegistry(directory, ['chat'], [{ id: 'loading' }, { id: 'ready' }])
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const readiness = await (await fetch(`${gateway.base}/readyz`)).json() as {
      upstreams?: Array<{ id: string; state: string }>
    }
    expect(readiness.upstreams).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'loading', state: 'loading' }),
      expect.objectContaining({ id: 'ready', state: 'ready' }),
    ]))
    const answer = await chat(gateway.base, 'grp_all')
    expect(answer.response.status).toBe(200)
    expect(loading.requests).toBe(0)
    expect(ready.models).toEqual(['ready-chat'])
  }, 20_000)
})
