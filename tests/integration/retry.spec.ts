// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The 429 policy, end to end (D67).
 *
 * The failure table says a 429 retries the same candidate and never fails over.
 * A real HTTP upstream proves the executor is wired into `aifudogs serve` and
 * that exhaustion returns the provider's 429 rather than an alternate route.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-retry-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

/** A streaming completion body the adapter can parse. */
function sseBody(): string {
  return [
    'data: {"choices":[{"delta":{"content":"ok"}}]}',
    '',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n')
}

interface Upstream {
  readonly baseUrl: string
  readonly requests: number
  close(): Promise<void>
}

/** An OpenAI-compatible upstream that 429s `failures` times, then answers. */
async function upstream(failures: number, status = 429): Promise<Upstream> {
  let requests = 0
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      requests += 1
      if (requests <= failures) {
        response.writeHead(status, { 'content-type': 'application/json', ...(status === 429 ? { 'retry-after': '0' } : {}) })
        response.end(JSON.stringify({ error: { message: 'not yet' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(sseBody())
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  cleanup.push(() => new Promise<void>((resolve) => { server.close(() => resolve()) }))
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    get requests() { return requests },
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()) }),
  }
}

/** A gateway config over one local upstream. */
function config(directory: string, baseUrl: string, attempts: number): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    apiKeys: [entitledApiKey({ key: 'sk-gw-retry-test', tenant: 'dev', principalId: 'developer', })],
    egress: { allowPrivate: true },
    upstream: { baseUrl, model: 'fake-model' },
    retry: { attempts, classes: { 'rate-limited': { attempts, initialDelayMs: 1, maxDelayMs: 1_000, jitterRatio: 0 } } },
  }
}

/** One chat request. */
async function chat(base: string): Promise<Response> {
  return await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-retry-test' },
    body: JSON.stringify({ model: 'local/fake-model', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

/** Start a gateway for one test. */
async function gateway(config: CliConfig, directory: string): Promise<string> {
  // The registry file is the model's one home; it carries the endpoint the
  // `upstream` shorthand used to supply and the group the key is entitled
  // through, so the shorthand branch no longer runs.
  await writeIntegrationRegistry(directory, ['fake-model'], [
    { id: 'local', ...(config.upstream?.baseUrl === undefined ? {} : { baseUrl: config.upstream.baseUrl }) },
  ])
  const running = await startGateway({ config, configPath: join(directory, 'gateway.config.yaml') })
  cleanup.push(() => running.dispose())
  return running.base
}

describe('the 429 policy (D67)', () => {
  it('retries the same candidate and answers the third attempt', async () => {
    const directory = await workspace()
    const fake = await upstream(2)
    const base = await gateway(config(directory, fake.baseUrl, 2), directory)
    const response = await chat(base)
    expect(response.status).toBe(200)
    expect(fake.requests).toBe(3)
  })

  it('returns the provider 429 when the budget is exhausted', async () => {
    const directory = await workspace()
    const fake = await upstream(Number.POSITIVE_INFINITY)
    const base = await gateway(config(directory, fake.baseUrl, 2), directory)
    const response = await chat(base)
    expect(response.status).toBe(429)
    expect(fake.requests).toBe(3)
  })

  it('does not retry a class the table sends to failover', async () => {
    const directory = await workspace()
    const fake = await upstream(Number.POSITIVE_INFINITY, 503)
    const base = await gateway(config(directory, fake.baseUrl, 5), directory)
    const response = await chat(base)
    expect(response.status).toBe(502)
    expect(fake.requests).toBe(1)
  })
})
