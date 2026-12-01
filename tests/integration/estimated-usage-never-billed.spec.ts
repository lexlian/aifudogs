// SPDX-License-Identifier: Apache-2.0
/**
 * AP3 — a self-counted token estimate is never billed.
 *
 * The provider's usage block is the billing truth. When a mock upstream answers
 * a successful chat request with SSE frames that carry no `usage`, the ledger
 * row must be flagged `estimated` and carry no `costMicros`. A control request
 * through the same gateway/SKU with a real usage block proves a rate card is
 * live: if a regression fed the self-counted estimate into `request.usage`, the
 * pricing plugin would price it and the estimated row would fail this suite.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream, writeCompletion } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-estimate-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

interface LedgerRow {
  readonly requestId?: string
  readonly estimated?: boolean
  readonly costMicros?: number
  readonly skuId?: string
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number }
}

/** Read the ledger's rows, waiting for the buffered writer to append them. */
async function waitForRows(path: string, count: number): Promise<LedgerRow[]> {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      const rows = (await readFile(path, 'utf8'))
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as LedgerRow)
      if (rows.length >= count || Date.now() > deadline) return rows
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** A successful SSE completion whose frames deliberately omit a usage block. */
function completionWithoutUsage(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-nousage',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content: 'no usage reported' } }],
  })}\n\n`)
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-nousage',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
  })}\n\n`)
  response.end('data: [DONE]\n\n')
}

/** A deployment config whose model has a rate card, so an estimate could be priced. */
function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({
      key: 'sk-gw-estimate',
      tenant: 'acme',
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
    })],
    egress: { allowPrivate: true },
    pricing: { validFrom: '1970-01-01T00:00:00Z' },
  }
}

function chat(base: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-estimate' },
    body: JSON.stringify({ model: 'grp_chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

describe('a missing provider usage block is never billed (AP3)', () => {
  it('flags the row estimated with no costMicros, even though the SKU is priceable', async () => {
    const directory = await workspace()
    const upstream = await startFakeUpstream({
      id: 'p1',
      reply: (_call, response) => completionWithoutUsage(response),
    })
    cleanup.push(() => upstream.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: upstream.baseUrl }],
      models: [{
        id: 'chat',
        capabilities: ['chat'],
        targets: [{ provider: 'p1' }],
        // A live card: 3 input at $1/1K + 6 output at $2/1K = 15,000 micros.
        pricing: { inputPer1k: 1, outputPer1k: 2 },
      }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1'] }] }],
    })
    const gateway = await startGateway({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())

    const estimatedResponse = await chat(gateway.base)
    expect(estimatedResponse.status).toBe(200)
    expect(await estimatedResponse.text()).toContain('no usage reported')

    // Control: the same gateway and SKU with a real provider usage block does
    // get priced. Without this, an absent cost could be blamed on a missing
    // card instead of on AP3 — a regression feeding estimates into
    // `request.usage` would then pass the suite unnoticed.
    upstream.setReply((_call, response) => writeCompletion(response, 'with usage', {
      prompt_tokens: 3,
      completion_tokens: 6,
      total_tokens: 9,
    }))
    const pricedResponse = await chat(gateway.base)
    expect(pricedResponse.status).toBe(200)
    await pricedResponse.text()

    // Disposing flushes the buffered writer, so both rows are on disk.
    await gateway.dispose()
    cleanup.pop()

    const rows = await waitForRows(join(directory, 'usage.jsonl'), 2)
    const estimatedRow = rows.find(row => row.estimated === true)
    const pricedRow = rows.find(row => row.estimated === false)
    expect(estimatedRow).toBeDefined()
    expect(pricedRow).toBeDefined()
    // The estimated row really did have tokens a buggy path could have priced:
    // the response text yields a self-counted output estimate.
    expect(estimatedRow!.usage?.outputTokens).toBeGreaterThan(0)
    // The control proves the card was live for this SKU.
    expect(pricedRow!.costMicros).toBe(15_000)
    expect(pricedRow!.skuId).toBe('p1:chat:-:-:text')

    // AP3: the estimate is flagged as such and carries no charge. Pricing did
    // not run for it at all (no `request.usage` from the provider), so unlike
    // the control row it has no billing facts — in particular no cost.
    expect(estimatedRow!.costMicros).toBeUndefined()
  })
})
