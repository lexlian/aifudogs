// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The priced ledger row.
 *
 * A live gateway prices the provider's usage block at the `complete` phase and
 * the append-only ledger carries `costMicros` together with the rate-card
 * version it was computed under — the two fields needed to reproduce a
 * statement after a rate change.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/**
 * Read the ledger's rows, waiting for the buffered writer to append.
 *
 * The response is written before the closing phases run, so the row lands a
 * moment after the client sees the reply; polling is what makes the assertion
 * about the row rather than about timing.
 * @param path - the ledger file.
 * @param count - how many rows to wait for.
 * @returns the parsed rows.
 */
async function waitForRows(path: string, count = 1): Promise<Array<{
  costMicros?: number
  rateCardVersion?: string
  priceSource?: string
  tierFromInputTokens?: number
  skuId?: string
  unpricedReason?: string
  contractCostMicros?: number
}>> {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      const rows = (await readFile(path, 'utf8'))
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as { costMicros?: number; rateCardVersion?: string; priceSource?: string; tierFromInputTokens?: number })
      if (rows.length >= count || Date.now() > deadline) return rows
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-priced-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

describe('a priced request reaches the ledger', () => {
  it('stamps costMicros and the rate-card version on the row', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: ledgerPath,
      apiKeys: [entitledApiKey({ key: 'sk-gw-price-test', tenant: 'dev', principalId: 'developer', })],
      pricing: { validFrom: '1970-01-01T00:00:00Z' },
    }
    // The mock reports 3 input and 6 output tokens: 3 × $1000/1K +
    // 6 × $2000/1K = $15.
    const models: ModelDescriptor[] = [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
      pricing: { inputPer1k: 1_000, outputPer1k: 2_000 },
    }]
    await writeIntegrationRegistry(directory, ['mock-chat'])
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    cleanup.push(() => gateway.dispose())

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-gw-price-test',
      },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)

    // Dispose flushes the buffered writer, so the row is on disk.
    await gateway.dispose()
    cleanup.pop()

    const rows = await waitForRows(ledgerPath)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.costMicros).toBe(15_000_000)
    // The version is stamped from the registry generation, not from config:
    // `pricing.version` was retired with the generation-stamped snapshot.
    expect(rows[0]?.rateCardVersion).toBe('registry@gen-1')
    // The SKU is the field per-SKU invoice reconciliation groups by; a row
    // without it lands in one `unknown` bucket.
    expect(rows[0]?.skuId).toBe('mock:mock-chat:-:-:text')
  })

  it('stamps the long-context tier that priced the request (D33)', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: ledgerPath,
      apiKeys: [entitledApiKey({ key: 'sk-gw-tier-test', tenant: 'dev', })],
    }
    // The mock reports 3 input tokens; a tier at 3 is in force, and the
    // registry states its rates per 1K (D33 carried into the descriptor).
    const models: ModelDescriptor[] = [{
      id: 'mock-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'mock', weight: 1 }],
      pricing: {
        inputPer1k: 1,
        outputPer1k: 2,
        tiers: [{ fromInputTokens: 3, inputPer1k: 5, outputPer1k: 7 }],
      },
    }]
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    cleanup.push(() => gateway.dispose())
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-tier-test' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    await gateway.dispose()
    cleanup.pop()

    const rows = await waitForRows(ledgerPath)
    expect(rows[0]?.tierFromInputTokens).toBe(3)
    expect(rows[0]?.costMicros).toBe(3 * 5_000 + 6 * 7_000)
  })

  it('leaves a request unpriced when the model has no rates', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: ledgerPath,
      apiKeys: [entitledApiKey({ key: 'sk-gw-price-test', tenant: 'dev', })],
    }
    const models: ModelDescriptor[] = [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }]
    await writeIntegrationRegistry(directory, ['mock-chat'])
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models })
    cleanup.push(() => gateway.dispose())

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-price-test' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)

    await gateway.dispose()
    cleanup.pop()

    const rows = await waitForRows(ledgerPath)
    expect(rows).toHaveLength(1)
    // No card, no cost — the row is honest about what it does not know, and
    // says *which* SKU it could not price and *why* (AP8).
    expect(rows[0]?.costMicros).toBeUndefined()
    expect(rows[0]?.skuId).toBe('mock:mock-chat:-:-:text')
    expect(rows[0]?.unpricedReason).toMatch(/no rate card prices the served model "mock-chat" \(requested "mock\/mock-chat"; SKU "mock:mock-chat:-:-:text"\)/)
  })

  it('prices a catalog-sourced model from the bundled catalog and stamps the source', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: ledgerPath,
      apiKeys: [entitledApiKey({ key: 'sk-gw-catalog-test', tenant: 'dev', })],
    }
    // The provider is the in-process mock (no baseUrl); the SKU is the real
    // OpenAI model id, so the bundled catalog has a card for it (D-BILL-1).
    const models: ModelDescriptor[] = [{
      id: 'gpt-4o-mini',
      capabilities: ['chat'],
      priceSource: 'catalog',
      targets: [{ provider: 'openai', model: 'gpt-4o-mini' }],
    }]
    const providers: ModelProvider[] = [{ id: 'openai', protocol: 'openai' }]
    await writeIntegrationRegistry(directory, ['gpt-4o-mini'], [{ id: 'openai' }])
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml'), models, providers })
    cleanup.push(() => gateway.dispose())
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-catalog-test' },
      body: JSON.stringify({ model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    await gateway.dispose()
    cleanup.pop()

    const rows = await waitForRows(ledgerPath)
    expect(rows[0]?.costMicros).toBeGreaterThan(0)
    expect(rows[0]?.priceSource).toBe('catalog')
    expect(rows[0]?.rateCardVersion).toContain('@pydantic/genai-prices')
  })
})

/**
 * A provider stub that answers both wire shapes with the same reported usage —
 * 3 input and 2 output tokens — so the two data-plane routes must produce the
 * same price fields on their rows.
 * @returns the stub's base URL.
 */
async function startProviderStub(): Promise<string> {
  const server: Server = createServer((request, response) => {
    request.on('data', () => { /* drained below */ })
    request.on('end', () => {
      if ((request.url ?? '').includes('/messages')) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('event: message_start\n')
        response.write(`data: ${JSON.stringify({
          type: 'message_start',
          message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } },
        })}\n\n`)
        response.write('event: content_block_delta\n')
        response.write(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } })}\n\n`)
        response.write('event: message_delta\n')
        response.write(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n`)
        response.write('event: message_stop\n')
        response.write(`data: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id: 'c1',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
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
  return `http://127.0.0.1:${address.port}/v1`
}

describe('the two data-plane routes project the same price fields', () => {
  /** Both routes' models: one priced with a tier at 3 input tokens, one not. */
  function models(): ModelDescriptor[] {
    return [
      {
        id: 'parity-chat',
        capabilities: ['chat'],
        priceSource: 'registry',
        targets: [{ provider: 'stub', weight: 1 }],
        pricing: {
          inputPer1k: 0.001,
          outputPer1k: 0.002,
          tiers: [{ fromInputTokens: 3, inputPer1k: 0.005, outputPer1k: 0.007 }],
        },
      },
      // No pricing block, catalog authority, an id the catalog does not know.
      { id: 'parity-noprice', capabilities: ['chat'], targets: [{ provider: 'stub', weight: 1 }] },
    ]
  }

  /** A gateway over the stub, with both models and a fresh ledger. */
  async function gateway(): Promise<{ base: string; ledgerPath: string; dispose: () => Promise<void> }> {
    const directory = await workspace()
    const ledgerPath = join(directory, 'usage.jsonl')
    const baseUrl = await startProviderStub()
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: ledgerPath,
      apiKeys: [entitledApiKey({ key: 'sk-gw-parity', tenant: 'dev', })],
      egress: { allowPrivate: true },
    }
    await writeIntegrationRegistry(directory, ['parity-chat', 'parity-noprice'], [{ id: 'stub' }])
    const started = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models: models(),
      providers: [{ id: 'stub', protocol: 'openai', baseUrl }],
    })
    cleanup.push(() => started.dispose())
    return { base: started.base, ledgerPath, dispose: () => started.dispose() }
  }

  it('writes the same price fields for a priced request on both routes', async () => {
    const running = await gateway()
    const headers = { 'content-type': 'application/json', authorization: 'Bearer sk-gw-parity' }
    const chat = await fetch(`${running.base}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'stub/parity-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(chat.status).toBe(200)
    await chat.text()
    const messages = await fetch(`${running.base}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'stub/parity-chat', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(messages.status).toBe(200)
    await messages.text()
    await running.dispose()

    const [chatRow, messagesRow] = await waitForRows(running.ledgerPath, 2)
    expect(chatRow?.skuId).toBe('stub:parity-chat:-:-:text')
    // The three fields `/v1/messages` used to drop.
    expect(messagesRow?.skuId).toBe(chatRow?.skuId)
    expect(messagesRow?.tierFromInputTokens).toBe(3)
    expect(messagesRow?.costMicros).toBe(chatRow?.costMicros)
    expect(messagesRow?.contractCostMicros).toBe(chatRow?.contractCostMicros)
    expect(messagesRow?.rateCardVersion).toBe(chatRow?.rateCardVersion)
  })

  it('gives an unpriced row on either route its reason and its SKU', async () => {
    const running = await gateway()
    const headers = { 'content-type': 'application/json', authorization: 'Bearer sk-gw-parity' }
    const messages = await fetch(`${running.base}/v1/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'stub/parity-noprice', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(messages.status).toBe(200)
    await messages.text()
    await running.dispose()

    const [row] = await waitForRows(running.ledgerPath)
    expect(row?.costMicros).toBeUndefined()
    expect(row?.skuId).toBe('stub:parity-noprice:-:-:text')
    expect(row?.unpricedReason).toMatch(/no rate card prices the served model "parity-noprice" \(requested "stub\/parity-noprice"; SKU "stub:parity-noprice:-:-:text"\)/)
  })
})
