// SPDX-License-Identifier: Apache-2.0
/**
 * End-to-end correctness of the async closing path.
 *
 * The composition root owns four facts a phase-level test cannot see: the
 * ledger is written independently of the deferred audit file, the chain resumes
 * at the durable head after a restart, a deferred cache write becomes a real
 * hit, and a mandatory publication while the ledger is still empty must not
 * fall back to the in-memory head (D8). Each case drives `startGateway` and the
 * on-disk evidence, with ordering assertions rather than timing thresholds.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { JsonlAnchorStore, fromNdjson, verifyChain } from '@aifudogs/gateway-audit'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import { eventually } from './helpers/eventually.ts'

const API_KEY = 'sk-gw-closing-correctness'
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace with a registry the gateway can load. */
async function workspace(models: readonly string[] = ['mock-chat'], providers: readonly { id: string }[] = [{ id: 'mock' }]): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-closing-correctness-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, models, providers)
  return directory
}

interface Overrides {
  readonly audit?: CliConfig['audit']
  readonly cache?: CliConfig['cache']
  readonly models?: readonly ModelDescriptor[]
}

function configFor(directory: string, overrides: Overrides = {}): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    egress: { allowPrivate: true },
    pricing: { validFrom: '1970-01-01T00:00:00Z' },
    audit: { mode: 'metadata_only', ...overrides.audit },
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'dev', principalId: 'developer' })],
    models: overrides.models ?? [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock' }],
      // The mock reports 3 input and 6 output tokens, so the row is worth
      // $0.015 on this card: the ledger must say so independently of audit I/O.
      pricing: { inputPer1k: 1_000, outputPer1k: 2_000 },
    }],
    ...(overrides.cache === undefined ? {} : { cache: overrides.cache }),
  }
}

async function chat(base: string, nonce: string): Promise<Response> {
  return await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: nonce }] }),
  })
}

interface StatusAudit {
  readonly verified: boolean | null
  readonly backlogRecords: number
  readonly dropped: number
}

async function statusOf(base: string): Promise<StatusAudit> {
  const response = await fetch(`${base}/admin/api/status`)
  expect(response.status).toBe(200)
  return ((await response.json()) as { audit: StatusAudit }).audit
}

/** Poll the durable files: a deferred write is visible when the drain lands. */
async function chainOf(directory: string, count: number) {
  await eventually(async () => {
    try {
      return fromNdjson(await readFile(join(directory, 'audit.jsonl'), 'utf8')).length === count
    } catch {
      return false
    }
  }, { label: `${count} audit records` })
  return fromNdjson(await readFile(join(directory, 'audit.jsonl'), 'utf8'))
}

interface UsageRow {
  readonly costMicros?: number
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number }
}

async function rowsOf(directory: string, count: number): Promise<UsageRow[]> {
  await eventually(async () => {
    try {
      return (await readFile(join(directory, 'usage.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).length === count
    } catch {
      return false
    }
  }, { label: `${count} usage rows` })
  return (await readFile(join(directory, 'usage.jsonl'), 'utf8')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line) as UsageRow)
}

/** A stub that records NDJSON export bodies and answers 200. */
async function startCollector(): Promise<{ baseUrl: string; bodies: string[] }> {
  const bodies: string[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the collector has no port')
  return { baseUrl: `http://127.0.0.1:${address.port}`, bodies }
}

/** A counting OpenAI-protocol stub, used to prove the deferred cache write lands. */
async function startChatStub(): Promise<{ baseUrl: string; calls: { count: number } }> {
  const calls = { count: 0 }
  const server: Server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      calls.count += 1
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-l1',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: { content: 'hello' } }],
      })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id: 'chatcmpl-l1',
        choices: [],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, calls }
}

describe('the async closing path, end to end', () => {
  it('bills the request while the audit file is still deferred, then drains a verifiable chain', async () => {
    const directory = await workspace()
    // Pricing descriptors must be injected as well as named in config: the
    // registry file carries only ids, not the rate-card prices.
    const models: ModelDescriptor[] = [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
      pricing: { inputPer1k: 1_000, outputPer1k: 2_000 },
    }]
    const gateway = await startGateway({
      config: configFor(directory, { audit: { durability: 'async', flushMs: 1_000_000 }, models }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
    })
    cleanup.push(() => gateway.dispose())

    for (const nonce of ['first', 'second']) {
      const response = await chat(gateway.base, nonce)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }

    // Two 200s, two ledger rows, and no audit file yet: billing is not gated
    // on the deferred write (AP3), and the ack contract is in-memory only (D1).
    expect(await statusOf(gateway.base)).toMatchObject({ backlogRecords: 2, dropped: 0 })
    expect(existsSync(join(directory, 'audit.jsonl'))).toBe(false)
    const rows = await rowsOf(directory, 2)
    expect(rows).toHaveLength(2)
    expect(rows.every(row => row.usage?.inputTokens === 3 && row.usage?.outputTokens === 6)).toBe(true)
    expect(rows.every(row => row.costMicros === 15_000_000)).toBe(true)

    await gateway.drain()
    const records = await chainOf(directory, 2)
    expect(records.map(record => record.seq)).toEqual([1, 2])
    expect(verifyChain(records).valid).toBe(true)
    expect(await statusOf(gateway.base)).toMatchObject({ backlogRecords: 0 })
  }, 20_000)

  it('resumes at the durable head after a restart', async () => {
    const directory = await workspace()
    const config = configFor(directory, { audit: { durability: 'async' } })
    const configPath = join(directory, 'gateway.config.yaml')

    const first = await startGateway({ config, configPath })
    cleanup.push(() => first.dispose())
    for (const nonce of ['one', 'two']) {
      const response = await chat(first.base, nonce)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }
    await first.drain()
    await first.dispose()
    cleanup.pop()

    const second = await startGateway({ config, configPath })
    cleanup.push(() => second.dispose())
    const response = await chat(second.base, 'three')
    expect(response.status).toBe(200)
    await response.arrayBuffer()
    await second.drain()
    await second.dispose()
    cleanup.pop()

    const records = await chainOf(directory, 3)
    expect(records.map(record => record.seq)).toEqual([1, 2, 3])
    expect(verifyChain(records).valid).toBe(true)
  }, 20_000)

  it('lands the deferred cache write in the store, then serves a hit', async () => {
    const directory = await workspace(['chat'], [{ id: 'upstream' }])
    const stub = await startChatStub()
    const models: ModelDescriptor[] = [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'upstream', weight: 1 }] }]
    const providers: ModelProvider[] = [{ id: 'upstream', protocol: 'openai', baseUrl: stub.baseUrl }]
    const gateway = await startGateway({
      config: configFor(directory, {
        audit: { durability: 'async' },
        cache: { l0: { enabled: false }, l1: { enabled: true, ttlSeconds: 60 } },
        models,
      }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const ask = async (nonce: string): Promise<Response> => {
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
        body: JSON.stringify({ model: 'upstream/chat', messages: [{ role: 'user', content: nonce }] }),
      })
      await response.arrayBuffer()
      return response
    }

    const before = stub.calls.count
    const miss = await ask('identical prompt')
    expect(miss.status).toBe(200)
    expect(miss.headers.get('x-gateway-cache')).toBe('miss')

    // The write was deferred at `complete`; wait for the queue gauge to show
    // it drained into the store, rather than for a sleep. (`gateway.drain()`
    // would correctly stop accepting new requests before the second ask.)
    await eventually(async () => {
      const metrics = await (await fetch(`${gateway.base}/metrics`)).text()
      return metrics.includes('gateway_cache_pending_records 0')
    }, { label: 'cache write drained' })
    const hit = await ask('identical prompt')
    expect(hit.status).toBe(200)
    expect(hit.headers.get('x-gateway-cache')).toBe('hit')
    expect(stub.calls.count - before).toBe(1)
  }, 30_000)

  it('publishes only the durable head after a tail drop, and ships every acked record to SIEM', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'error').mockImplementation(message => { logs.push(String(message)) })
    const collector = await startCollector()
    const directory = await workspace()
    const anchors = join(directory, 'audit.anchors.jsonl')
    const gateway = await startGateway({
      config: configFor(directory, {
        audit: {
          durability: 'async',
          flushMs: 1_000_000,
          maxBufferedRecords: 1,
          checkpoint: { chainId: 'd8-chain', ledgerId: 'closing-ledger', unsigned: true, anchors, everyRecords: 1 },
          export: { driver: 'ndjson', url: `${collector.baseUrl}/audit`, batchSize: 1, intervalMs: 10 },
        },
      }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    for (let index = 1; index <= 3; index += 1) {
      const response = await chat(gateway.base, `request-${index}`)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }
    const pending = await statusOf(gateway.base)
    expect(pending).toMatchObject({ backlogRecords: 1, dropped: 2 })
    expect(pending.verified).toBe(true)

    // Give the export timer time to run a mandatory publication while the
    // durable ledger is still empty and the in-memory chain is at seq 3.
    await new Promise(resolve => setTimeout(resolve, 150))
    const parsed = logs.map(line => {
      try { return JSON.parse(line) as { event?: string } } catch { return {} }
    })
    expect(parsed.some(event => event.event === 'undurable-head')).toBe(false)
    expect((await statusOf(gateway.base)).verified).toBe(true)

    await gateway.drain()
    const anchorStore = new JsonlAnchorStore(anchors)
    await eventually(async () => (await anchorStore.read('d8-chain')).length === 1, { label: 'one durable anchor' })
    const published = await anchorStore.read('d8-chain')
    expect(published[0]?.seq).toBe(1)

    await eventually(async () => collector.bodies.length > 0, { label: 'export request' })
    const exported = collector.bodies.flatMap(body => body.trim().split('\n').filter(Boolean))
      .map(line => JSON.parse(line) as { seq: number })
    // The exporter merges the in-memory window with the durable reader, so the
    // two records the local writer refused still reach SIEM exactly once — the
    // evidence is not silently lost even though the file keeps a prefix (D4).
    expect(exported.map(record => record.seq)).toEqual([1, 2, 3])

    const records = await chainOf(directory, 1)
    expect(records.map(record => record.seq)).toEqual([1])
    expect(verifyChain(records).valid).toBe(true)
    expect((await statusOf(gateway.base)).verified).toBe(true)
  }, 30_000)
})
