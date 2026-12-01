// SPDX-License-Identifier: Apache-2.0
/**
 * L1 through the real composition root (D-C5, D-C7).
 *
 * `http/tests/cache-l1.spec.ts` proves the handler and the plugins. This proves
 * the part that only `serve.ts` can get wrong: building the store, passing the
 * policy to the first-party set, and giving the handler the single-flight group
 * and the stats. A real `aifudogs serve` process and a real stub upstream.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

const API_KEY = 'sk-gw-cache-l1'
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A stub that counts provider calls. */
interface Stub {
  readonly baseUrl: string
  readonly calls: { count: number }
}

async function startStub(): Promise<Stub> {
  const calls = { count: 0 }
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      calls.count++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'hello' } }],
      })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-1',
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
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, calls }
}

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-cache-l1-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['chat'], [{ id: 'mock-upstream' }])
  return directory
}

function config(directory: string, l1Enabled: boolean): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'dev', })],
    egress: { allowPrivate: true },
    cache: { l1: { enabled: l1Enabled, ttlSeconds: 60 }, l0: { enabled: false } },
  }
}

/** A fresh stub and registry per test: the stub's lifetime is the test's. */
async function upstream(): Promise<{ stub: Stub; providers: ModelProvider[]; models: ModelDescriptor[] }> {
  const stub = await startStub()
  return {
    stub,
    providers: [{ id: 'mock-upstream', protocol: 'openai', baseUrl: stub.baseUrl }],
    models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'mock-upstream', weight: 1 }] }],
  }
}

const ask = (base: string): Promise<Response> => fetch(`${base}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  body: JSON.stringify({ model: 'mock-upstream/chat', messages: [{ role: 'user', content: 'identical prompt' }] }),
})

/**
 * Wait until the deferred write is visible in the store.
 *
 * The response path hands the write to the bounded queue (D-C5), so the first
 * response can finish before the entry exists: a second request sent
 * immediately after it is a legitimate miss. The status snapshot's `entries`
 * is the store's own count, so it is the observable that says the write
 * landed. Polling it keeps the test deterministic without waiting on the
 * queue's internal timer.
 * @param base - the running gateway's base URL.
 */
async function waitForCachedEntry(base: string): Promise<void> {
  const deadline = Date.now() + 2_000
  while (Date.now() < deadline) {
    const status = await fetch(`${base}/admin/api/status`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    })
    const snapshot = await status.json() as { cache: { L1: { entries: number | null } } }
    if ((snapshot.cache.L1.entries ?? 0) > 0) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('the L1 entry did not reach the store')
}

describe('L1 through aifudogs serve (D-C5)', () => {
  it('serves the second identical request without a provider call, and says so on the ledger row', async () => {
    const directory = await workspace()
    const { stub, providers, models } = await upstream()
    const gateway = await startGateway({
      config: config(directory, true),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })

    const before = stub.calls.count
    const first = await ask(gateway.base)
    expect(first.status).toBe(200)
    expect(first.headers.get('x-gateway-cache')).toBe('miss')
    await first.text()
    await waitForCachedEntry(gateway.base)

    const second = await ask(gateway.base)
    expect(second.status).toBe(200)
    expect(second.headers.get('x-gateway-cache')).toBe('hit')
    await second.text()

    expect(stub.calls.count - before).toBe(1)

    // The status snapshot reports L1 as enabled with its counters.
    const status = await fetch(`${gateway.base}/admin/api/status`, {
      headers: { authorization: `Bearer ${API_KEY}` },
    })
    const snapshot = await status.json() as { cache: { L1: { enabled: boolean; hits: number | null } } }
    expect(snapshot.cache.L1.enabled).toBe(true)
    expect(snapshot.cache.L1.hits).toBe(1)

    await gateway.dispose()
    const rows = (await readFile(join(directory, 'usage.jsonl'), 'utf8'))
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as { cache?: { hit?: string; avoidedInputTokens?: number }; usage: { inputTokens: number } })
    const hit = rows.at(-1)!
    expect(hit.cache?.hit).toBe('gateway')
    expect(hit.usage.inputTokens).toBe(0)
    expect(hit.cache?.avoidedInputTokens).toBe(3)
  }, 30_000)

  it('reports the layer off rather than omitting the header', async () => {
    const directory = await workspace()
    const { stub, providers, models } = await upstream()
    const gateway = await startGateway({
      config: config(directory, false),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())
    const before = stub.calls.count
    const one = await ask(gateway.base)
    const oneText = await one.text()
    expect(one.status, oneText).toBe(200)
    const two = await ask(gateway.base)
    const twoText = await two.text()
    expect(two.status, twoText).toBe(200)
    expect(stub.calls.count - before).toBe(2)
    const second = await ask(gateway.base)
    // A disabled layer is a fact, not a missing header: `off` and `bypass`
    // must not look the same to a client.
    expect(second.headers.get('x-gateway-cache')).toBe('off')
    await second.text()
  }, 30_000)
})
