// SPDX-License-Identifier: Apache-2.0
/**
 * the header hop count and the ledger hop count are one fact.
 *
 * The header used to count `outcome === 'error'` entries while the ledger
 * counted `attempts − 1`. They agreed only while exactly one terminal attempt
 * ended the walk; for `[error, error]` the header said 2 and the ledger 1.
 * Decision §9 Q1 settled on transitions made, so both read
 * core's `hopsOf`. This spec drives the real data plane for every outcome
 * sequence and compares the two surfaces byte-for-byte as numbers.
 */

import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { FAILOVER_ATTEMPTS } from '@aifudogs/gateway-core'
import type { GatewayRequest, RequestUsage, UsageAttempt } from '@aifudogs/gateway-core'
import { GatewayError } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { UpstreamDispatch } from '@aifudogs/gateway-http'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, entitledRegistry, testIdentity } from './helpers.ts'

interface RunningGateway {
  readonly base: string
  readonly usage: RequestUsage[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

async function startGateway(dispatch: UpstreamDispatch): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({ identity: [testIdentity()], registry })) runtime.use(plugin)
  // The walk's attempts are installed by the dispatch itself (the composition
  // root's job in production) so both surfaces see the same array.
  await runtime.ready()
  const usage: RequestUsage[] = []
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch,
    heartbeatMs: 10,
    onUsage: record => usage.push(record),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    usage,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

const body = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }], stream: true })

function attempt(outcome: UsageAttempt['outcome']): UsageAttempt {
  return { model: 'mock-chat', provider: 'mock', outcome }
}

/** Drive one walk shape through the real gateway and read both hop counts. */
async function hopCounts(sequence: readonly UsageAttempt[]): Promise<{ header: number; ledger: number }> {
  const gateway = await startGateway(async function* (request: GatewayRequest) {
    if (sequence.length > 0) request.metadata.set(FAILOVER_ATTEMPTS, [...sequence])
    if (sequence.at(-1)?.outcome === 'error') {
      throw new GatewayError('upstream_error', 'the upstream stream failed')
    }
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'finish', reason: 'stop' }
  })
  const response = await fetch(`${gateway.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })
  await response.text()
  const header = Number(response.headers.get('x-gateway-fallback-count'))
  const ledger = gateway.usage[0]?.failoverCount
  if (ledger === undefined) throw new Error('no usage record was settled')
  return { header, ledger }
}

describe('failover hop parity — header equals ledger (D2)', () => {
  const cases: ReadonlyArray<readonly [string, readonly UsageAttempt[], number]> = [
    ['no walk', [], 0],
    ['first candidate serves', [attempt('ok')], 0],
    ['one failure then a served attempt', [attempt('error'), attempt('ok')], 1],
    ['all candidates fail', [attempt('error'), attempt('error')], 1],
  ]

  for (const [name, sequence, expected] of cases) {
    it(`${name}: header ${expected} === ledger ${expected}`, async () => {
      const counts = await hopCounts(sequence)
      expect(counts.header).toBe(expected)
      expect(counts.ledger).toBe(expected)
      expect(counts.header).toBe(counts.ledger)
    })
  }
})
