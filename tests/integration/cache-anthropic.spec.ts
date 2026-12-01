// SPDX-License-Identifier: Apache-2.0
/**
 * The Anthropic Messages route carries its cache markers (D-C1).
 *
 * This is the regression for the finding that made the L0 claim false: the
 * breakpoint function existed and nothing called it, and `/v1/messages` was a
 * 501 because the passthrough was never wired. A real `aifudogs serve` process
 * and a real Anthropic-shaped stub are used, because the property under test is
 * the body that leaves the gateway and the row it settles.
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

const API_KEY = 'sk-gw-cache-anthropic'
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** An Anthropic stub that records the body it received. */
interface Stub {
  readonly baseUrl: string
  readonly bodies: Array<Record<string, unknown>>
}

async function startAnthropicStub(): Promise<Stub> {
  const bodies: Array<Record<string, unknown>> = []
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      bodies.push(JSON.parse(raw === '' ? '{}' : raw) as Record<string, unknown>)
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: message_start\n')
      response.write(`data: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } },
      })}\n\n`)
      response.write('event: content_block_delta\n')
      response.write(`data: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'hello' },
      })}\n\n`)
      response.write('event: message_delta\n')
      response.write(`data: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: { output_tokens: 2 },
      })}\n\n`)
      response.write('event: message_stop\n')
      response.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      response.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()) }))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, bodies }
}

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-cache-anthropic-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['claude-chat'], [{ id: 'anthropic-mock' }])
  return directory
}

function config(directory: string, l0Enabled: boolean): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'dev', })],
    egress: { allowPrivate: true },
    cache: { l0: { enabled: l0Enabled } },
  }
}

/** A prompt long enough to pass the 1024-token minimum. */
const longPrefix = 'You are a careful enterprise assistant. '.repeat(300)

function anthropicBody(): string {
  return JSON.stringify({
    model: 'anthropic-mock/claude-chat',
    max_tokens: 64,
    system: [{ type: 'text', text: longPrefix }],
    tools: [
      { name: 'search', description: 'search', input_schema: { type: 'object' } },
      { name: 'lookup', description: 'lookup', input_schema: { type: 'object' } },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'second question' }] },
    ],
  })
}

const messages = (base: string): Promise<Response> => fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  body: anthropicBody(),
})

describe('the Anthropic route and L0 (D-C1)', () => {
  it('forwards a body with cache_control at every stable boundary', async () => {
    const directory = await workspace()
    const stub = await startAnthropicStub()
    const providers: ModelProvider[] = [
      { id: 'anthropic-mock', protocol: 'openai', baseUrl: stub.baseUrl },
    ]
    const models: ModelDescriptor[] = [
      { id: 'claude-chat', capabilities: ['chat'], targets: [{ provider: 'anthropic-mock', weight: 1 }] },
    ]
    const gateway = await startGateway({
      config: config(directory, true),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const response = await messages(gateway.base)
    expect(response.status).toBe(200)
    await response.text()

    expect(stub.bodies).toHaveLength(1)
    const forwarded = stub.bodies[0]!
    const system = forwarded.system as Array<Record<string, unknown>>
    const tools = forwarded.tools as Array<Record<string, unknown>>
    const conversation = forwarded.messages as Array<Record<string, unknown>>
    expect(system.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    expect(tools.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    // The last stable message is the assistant turn before the new question.
    const stable = conversation[1]!.content as Array<Record<string, unknown>>
    expect(stable.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    // The new turn is variable and must not be marked.
    const variable = conversation[2]!.content as Array<Record<string, unknown>>
    expect(variable.at(-1)?.cache_control).toBeUndefined()
  }, 30_000)

  it('forwards the caller body byte for byte except the served model id when L0 is off', async () => {
    const directory = await workspace()
    const stub = await startAnthropicStub()
    const providers: ModelProvider[] = [{ id: 'anthropic-mock', protocol: 'openai', baseUrl: stub.baseUrl }]
    const models: ModelDescriptor[] = [
      { id: 'claude-chat', capabilities: ['chat'], targets: [{ provider: 'anthropic-mock', weight: 1 }] },
    ]
    const gateway = await startGateway({
      config: config(directory, false),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const response = await messages(gateway.base)
    expect(response.status).toBe(200)
    await response.text()
    // Model groups v2 made `<provider>/<model>` the caller's address. The route
    // resolves it and sends the **served** id; every other byte is the caller's
    // (packages/http/src/routes/messages.ts).
    const expected = JSON.stringify(JSON.parse(anthropicBody()))
      .replace('"model":"anthropic-mock/claude-chat"', '"model":"claude-chat"')
    expect(JSON.stringify(stub.bodies[0])).toBe(expected)
  }, 30_000)

  it('records the prefix identity on the usage row', async () => {
    const directory = await workspace()
    const stub = await startAnthropicStub()
    const providers: ModelProvider[] = [{ id: 'anthropic-mock', protocol: 'openai', baseUrl: stub.baseUrl }]
    const models: ModelDescriptor[] = [
      { id: 'claude-chat', capabilities: ['chat'], targets: [{ provider: 'anthropic-mock', weight: 1 }] },
    ]
    const gateway = await startGateway({
      config: config(directory, true),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const response = await messages(gateway.base)
    await response.text()
    await gateway.dispose()

    const rows = (await readFile(join(directory, 'usage.jsonl'), 'utf8'))
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as { cache?: { prefixHash?: string; breakpoints?: number; namespace?: string } })
    const row = rows.at(-1)!
    expect(row.cache?.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.cache?.breakpoints).toBe(3)
    expect(row.cache?.namespace).toBe('dev')
  }, 30_000)
})
