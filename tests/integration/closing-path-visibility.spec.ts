// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { fromNdjson, verifyChain } from '@aifudogs/gateway-audit'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * Visibility and tail-drop evidence for the async closing path.
 *
 * The queue is deliberately given a one-record bound and a never-firing timer:
 * that makes the drop deterministic without a concurrent fake sink, while the
 * real gateway still owns the writer, the status snapshot and the metrics.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  vi.restoreAllMocks()
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-closing-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

function configFor(directory: string, audit: CliConfig['audit']): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    egress: { allowPrivate: true },
    audit: { mode: 'metadata_only', ...audit },
    apiKeys: [entitledApiKey({ key: 'sk-gw-closing-test', tenant: 'dev', principalId: 'developer' })],
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
  }
}

async function chat(base: string, nonce: string): Promise<void> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-closing-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: nonce }] }),
  })
  expect(response.status).toBe(200)
  await response.arrayBuffer()
}

/** An Anthropic-shaped stub: the Messages route needs a native SSE provider. */
async function startAnthropicStub(): Promise<string> {
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST') { response.writeHead(404).end(); return }
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } },
      })}\n\n`)
      response.write(`event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' },
      })}\n\n`)
      response.write(`event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 },
      })}\n\n`)
      response.write('event: message_stop\ndata: {"type":"message_stop"}\n\n')
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return `http://127.0.0.1:${address.port}/v1`
}

async function anthropicWorkspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-closing-messages-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['claude-chat'], [{ id: 'anthropic-mock' }])
  return directory
}

/** Send one Messages request in either wire shape. */
async function messages(base: string, stream: boolean): Promise<void> {
  const response = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-closing-test' },
    body: JSON.stringify({
      model: 'anthropic-mock/claude-chat',
      max_tokens: 64,
      stream,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    }),
  })
  expect(response.status).toBe(200)
  await response.arrayBuffer()
}

/** Read the chain file once `count` records have landed. */
async function chainOf(directory: string, count: number) {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      const records = fromNdjson(await readFile(join(directory, 'audit.jsonl'), 'utf8'))
      if (records.length >= count || Date.now() > deadline) return records
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

interface StatusAudit {
  readonly backlogRecords: number
  readonly backlogBytes: number
  readonly dropped: number
}

describe('the async closing path, observed', () => {
  it('shows backlog before loss, counts drops, and keeps a verifiable tail', async () => {
    const logs: string[] = []
    vi.spyOn(console, 'error').mockImplementation(message => { logs.push(String(message)) })
    const directory = await workspace()
    const gateway = await startGateway({
      config: configFor(directory, {
        durability: 'async',
        maxBufferedRecords: 1,
        flushMs: 1_000_000,
      }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    await chat(gateway.base, 'first')
    const before = await (await fetch(`${gateway.base}/admin/api/status`)).json() as { audit: StatusAudit }
    expect(before.audit.backlogRecords).toBe(1)
    expect(before.audit.backlogBytes).toBeGreaterThan(0)
    expect(before.audit.dropped).toBe(0)

    await chat(gateway.base, 'second')
    await chat(gateway.base, 'third')

    const after = await (await fetch(`${gateway.base}/admin/api/status`)).json() as { audit: StatusAudit }
    expect(after.audit.backlogRecords).toBe(1)
    expect(after.audit.dropped).toBe(2)
    const metrics = await (await fetch(`${gateway.base}/metrics`)).text()
    expect(metrics).toContain('gateway_audit_dropped_records_total 2')
    expect(metrics).toContain('gateway_audit_pending_records 1')

    const events = logs.map(line => {
      try { return JSON.parse(line) as { type?: string; event?: string; dropped?: number } } catch { return {} }
    })
    expect(events.some(event => event.type === 'audit' && event.event === 'backlog-high')).toBe(true)
    // drops are counted per record but logged at most once per interval, so
    // the two refused records arrive as one immediate line and one flushed
    // total rather than one stack-bearing line each. The sum is asserted after
    // close, where the flush runs.
    const drops = events.filter(event => event.type === 'audit' && event.event === 'records-dropped')
    expect(drops.length).toBeLessThanOrEqual(2)
    expect(drops.reduce((total, event) => total + (event.dropped ?? 0), 0)).toBeGreaterThanOrEqual(1)

    // Drain is what makes the buffered record durable; the two refused ones
    // are absent, so the file is a contiguous prefix and still verifies.
    await gateway.drain()
    const afterDrain = logs.map(line => {
      try { return JSON.parse(line) as { type?: string; event?: string } } catch { return {} }
    })
    expect(afterDrain.some(event => event.event === 'undurable-head')).toBe(false)
    await gateway.dispose()
    cleanup.pop()
    const flushed = logs.map(line => {
      try { return JSON.parse(line) as { type?: string; event?: string; dropped?: number } } catch { return {} }
    }).filter(event => event.type === 'audit' && event.event === 'records-dropped')
    expect(flushed.reduce((total, event) => total + (event.dropped ?? 0), 0)).toBe(2)
    expect(flushed.length).toBeLessThanOrEqual(2)
    const records = await chainOf(directory, 1)
    expect(records.map(record => record.seq)).toEqual([1])
    expect(verifyChain(records).valid).toBe(true)
  })

  it('keeps concurrent records contiguous with normal bounds', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: configFor(directory, { durability: 'async' }),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    cleanup.push(() => gateway.dispose())

    await Promise.all(Array.from({ length: 10 }, (_, index) => chat(gateway.base, `request-${index}`)))
    await gateway.drain()
    await gateway.dispose()
    cleanup.pop()

    const records = await chainOf(directory, 10)
    expect(records.map(record => record.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    expect(verifyChain(records).valid).toBe(true)
  })

  it('answers both Messages shapes while the durable write is still pending', async () => {
    const baseUrl = await startAnthropicStub()
    const directory = await anthropicWorkspace()
    const providers: ModelProvider[] = [{ id: 'anthropic-mock', protocol: 'openai', baseUrl }]
    const models: ModelDescriptor[] = [{
      id: 'claude-chat', capabilities: ['chat'], targets: [{ provider: 'anthropic-mock', weight: 1 }],
    }]
    const gateway = await startGateway({
      config: configFor(directory, { durability: 'async', flushMs: 1_000_000 }),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    for (const stream of [false, true]) {
      await messages(gateway.base, stream)
      const status = await (await fetch(`${gateway.base}/admin/api/status`)).json() as { audit: StatusAudit }
      // The response finished and the record is already queued; with a
      // never-firing timer the file write cannot have run yet.
      expect(status.audit.backlogRecords).toBe(stream ? 2 : 1)
      expect(status.audit.dropped).toBe(0)
    }

    await gateway.drain()
    const records = await chainOf(directory, 2)
    expect(records.map(record => record.seq)).toEqual([1, 2])
    expect(verifyChain(records).valid).toBe(true)
  })
})
