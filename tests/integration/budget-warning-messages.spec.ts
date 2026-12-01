// SPDX-License-Identifier: Apache-2.0
/**
 * The Anthropic Messages surface carries the budget warning header too.
 *
 * The emitter used to live only in the chat route, so a warn threshold crossed
 * by `/v1/messages` admitted the request but told the caller nothing. Both
 * routes now use the same helper; this test pins the wire fact on the second
 * surface, including the once-per-window suppression.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

const API_KEY = 'sk-gw-budget-messages'
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** An Anthropic wire stub with just enough SSE to settle usage. */
async function startStub(): Promise<{ baseUrl: string }> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write('event: message_start\n')
      response.write(`data: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } },
      })}\n\n`)
      response.write('event: content_block_delta\n')
      response.write(`data: ${JSON.stringify({
        type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' },
      })}\n\n`)
      response.write('event: message_delta\n')
      response.write(`data: ${JSON.stringify({
        type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 },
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
  return { baseUrl: `http://127.0.0.1:${address.port}/v1` }
}

async function workspace(): Promise<{ directory: string; database: ControlPlaneStore }> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-budget-messages-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['claude-chat'], [{ id: 'anthropic-mock' }])
  const sqlite = new SqliteDatabase(join(directory, 'control.sqlite'))
  cleanup.push(() => sqlite.close())
  await ControlPlaneStore.migrate(sqlite)
  const store = new ControlPlaneStore(sqlite)
  await store.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'batch' })
  await store.createBudgetLimit({ orgId: 'acme' }, {
    id: 'lim-batch',
    targetKind: 'budget_tag',
    targetId: 'batch',
    window: 'daily',
    warnMicros: 400,
    hardMicros: 10_000_000,
  })
  return { directory, database: store }
}

function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'developer', budgetTag: 'batch' })],
    egress: { allowPrivate: true },
    budgets: {
      source: 'control-db',
      database: join(directory, 'control.sqlite'),
      orgs: ['acme'],
      maxOutputTokens: 1024,
    },
  }
}

const message = (base: string): Promise<Response> => fetch(`${base}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
  body: JSON.stringify({
    model: 'anthropic-mock/claude-chat',
    max_tokens: 64,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  }),
})

describe('the budget warning on the Messages surface', () => {
  it('emits and then suppresses X-Gateway-Budget-Warning', async () => {
    const { directory } = await workspace()
    const stub = await startStub()
    const providers: ModelProvider[] = [
      { id: 'anthropic-mock', protocol: 'openai', baseUrl: stub.baseUrl },
    ]
    const models: ModelDescriptor[] = [{
      id: 'claude-chat', capabilities: ['chat'], targets: [{ provider: 'anthropic-mock', weight: 1 }],
      pricing: { inputPer1k: 1, outputPer1k: 1 },
    }]
    const gateway = await startGateway({
      config: config(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const first = await message(gateway.base)
    const firstBody = await first.text()
    expect(first.status, firstBody).toBe(200)
    const warning = first.headers.get('x-gateway-budget-warning')
    expect(warning).not.toBeNull()
    expect(warning).toContain('scope=budget-tag/batch')
    expect(warning).toContain('remaining=')
    expect(warning).toContain('window=')

    const second = await message(gateway.base)
    expect(second.status).toBe(200)
    await second.text()
    expect(second.headers.get('x-gateway-budget-warning')).toBeNull()
  })
})
