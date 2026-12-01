// SPDX-License-Identifier: Apache-2.0
/**
 * Streaming and billing across a failover (design §5.3, §5.4; test plan
 * properties 7 and 8).
 *
 * The no-replay case is a **handshake**: the first provider emits one chunk
 * and then waits for the client to acknowledge reading it before dropping the
 * connection. A gateway that buffered the stream would never let the client
 * read that chunk, so the provider would never fail and the test would
 * deadlock — the buffering implementation fails by construction, not by a
 * timing threshold.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey } from './helpers/entitlement.ts'
import { writeRegistry } from './helpers/registry.ts'
import { startFakeUpstream, writeCompletion, writeFirstChunkThenFail, writeStatus } from './helpers/upstream.ts'

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-failover-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A deployment config over one workspace. */
function config(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({
      key: 'sk-gw-failover',
      tenant: 'acme',
      virtualModels: ['grp_chat'],
      operations: ['chat:complete', 'models:list'],
    })],
    egress: { allowPrivate: true },
    pricing: { validFrom: '1970-01-01T00:00:00Z' },
  }
}

/** One streaming chat request. */
function streamChat(base: string): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-failover' },
    body: JSON.stringify({
      model: 'grp_chat',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
}

/** Wait for the ledger's buffered writer to append one row. */
async function ledgerRow(path: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      const rows = (await readFile(path, 'utf8'))
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
      if (rows.length > 0) return rows[0]!
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    if (Date.now() > deadline) throw new Error('the ledger row did not arrive')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** A resolvable promise, used for the streaming handshake. */
function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(resolved => {
    resolve = resolved
  })
  return { promise, resolve }
}

describe('failover and streaming', () => {
  it('fails over before the first chunk and serves the second provider', async () => {
    const directory = await workspace()
    const p1 = await startFakeUpstream({
      id: 'p1',
      reply: (_call, response) => writeStatus(response, 500),
    })
    const p2 = await startFakeUpstream({
      id: 'p2',
      reply: (_call, response) => writeCompletion(response, 'from-p2'),
    })
    cleanup.push(() => p1.close())
    cleanup.push(() => p2.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())

    const response = await streamChat(gateway.base)
    expect(response.status).toBe(200)
    const body = await response.text()
    expect(body).toContain('from-p2')
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(1)
    // Two attempts, one of them before the head committed: one hop taken, and
    // the header says so (design §5.4; the API spec calls the value "failover
    // hops taken"). `Model-Resolved` names the pair that served.
    expect(response.headers.get('x-gateway-fallback-count')).toBe('1')
    expect(response.headers.get('x-gateway-model-resolved')).toBe('chat')
  })

  it('never replays a stream after the first chunk, even when the provider then fails', async () => {
    const directory = await workspace()
    const acknowledged = deferred()
    const p1 = await startFakeUpstream({
      id: 'p1',
      reply: (_call, response) => writeFirstChunkThenFail(response, acknowledged.promise, 'first-and-only'),
    })
    const p2 = await startFakeUpstream({
      id: 'p2',
      reply: (_call, response) => writeCompletion(response, 'replayed'),
    })
    cleanup.push(() => p1.close())
    cleanup.push(() => p2.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{ id: 'chat', capabilities: ['chat'], targets: [{ provider: 'p1' }, { provider: 'p2' }] }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })
    cleanup.push(() => gateway.dispose())

    const response = await streamChat(gateway.base)
    expect(response.status).toBe(200)
    const body = response.body
    expect(body).not.toBeNull()
    const reader = body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const frames: string[] = []
    let firstSeen = false

    // Read until the provider's first chunk arrives, then acknowledge it. If
    // the gateway buffered, this loop never advances and the provider never
    // fails: the test times out, which is the failure the property wants.
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        frames.push(frame)
        if (!firstSeen && frame.includes('first-and-only')) {
          firstSeen = true
          acknowledged.resolve()
        }
        boundary = buffer.indexOf('\n\n')
      }
    }

    expect(firstSeen).toBe(true)
    const text = frames.join('\n')
    // One stream, one copy of the content, no replay from p2.
    expect(text.match(/first-and-only/g)).toHaveLength(1)
    expect(text).not.toContain('replayed')
    // The abnormal ending is a structured terminal frame, not a truncated body.
    // It names the address the caller asked for, the pair that was attempted
    // and the class the failure fell into (design §5.3), while the frame's
    // `model` stays the served id.
    const data = frames
      .filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
      .map(frame => JSON.parse(frame.slice(6)) as Record<string, unknown>)
    const terminal = data.at(-1) as { model?: string; error?: Record<string, unknown> }
    expect(terminal.model).toBe('chat')
    expect(terminal.error).toMatchObject({
      code: 'upstream_error',
      requested_model: 'grp_chat',
      attempts: [{ provider: 'p1', model: 'chat' }],
      failure_class: 'transport',
    })
    expect(text).toContain('data: [DONE]')
    // No hop was taken: the committed candidate failed and the walk stayed put.
    expect(response.headers.get('x-gateway-fallback-count')).toBe('0')
    expect(p1.requests).toBe(1)
    expect(p2.requests).toBe(0)
  })
})

describe('failover billing', () => {
  it('bills the served provider and model, and records the requested address', async () => {
    const directory = await workspace()
    const p1 = await startFakeUpstream({
      id: 'p1',
      reply: (_call, response) => writeStatus(response, 500),
    })
    const p2 = await startFakeUpstream({
      id: 'p2',
      reply: (_call, response) => writeCompletion(response, 'from-p2', {
        prompt_tokens: 3,
        completion_tokens: 6,
        total_tokens: 9,
      }),
    })
    cleanup.push(() => p1.close())
    cleanup.push(() => p2.close())
    await writeRegistry(directory, {
      providers: [{ id: 'p1', baseUrl: p1.baseUrl }, { id: 'p2', baseUrl: p2.baseUrl }],
      models: [{
        id: 'chat',
        capabilities: ['chat'],
        targets: [{ provider: 'p1' }, { provider: 'p2' }],
        // 3 input at $1/1K + 6 output at $2/1K = $0.015 = 15,000 micros.
        pricing: { inputPer1k: 1, outputPer1k: 2 },
      }],
      virtualModels: [{ id: 'grp_chat', models: [{ model: 'chat', providers: ['p1', 'p2'] }] }],
    })
    const gateway = await startGateway({ config: config(directory), configPath: join(directory, 'gateway.config.yaml') })

    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-failover' },
      body: JSON.stringify({ model: 'grp_chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)
    // The buffered path reads the same count after `finish()` has moved the
    // walk's attempts onto the accumulator: one failed candidate (a 500) and
    // one that served.
    expect(response.headers.get('x-gateway-fallback-count')).toBe('1')
    await gateway.dispose()
    cleanup.pop()

    const row = await ledgerRow(join(directory, 'usage.jsonl'))
    // The request carried the VM address; the row names the pair that
    // actually served it, and prices that pair (§5.6).
    expect(row).toMatchObject({
      requestedModel: 'grp_chat',
      servedModel: 'chat',
      model: 'chat',
      provider: 'p2',
      failoverCount: 1,
      costMicros: 15_000,
      // The SKU names the served provider, so a reconciliation cannot bill the
      // failed first candidate.
      skuId: 'p2:chat:-:-:text',
    })
    expect(row.attempts).toMatchObject([
      { provider: 'p1', model: 'chat', outcome: 'error', errorCode: 'server' },
      { provider: 'p2', model: 'chat', outcome: 'ok' },
    ])
  })
})
