// SPDX-License-Identifier: Apache-2.0
/**
 * The GenAI span names the exact chained audit record it joins to.
 *
 * The old join was only by a shared `traceId`/`requestId`: two records under one
 * trace were indistinguishable, and a span/record mismatch was undetectable.
 * The audit producer now publishes the real `AuditRecord.hash` to the request
 * scope, and the HTTP layer reads it when it builds the span.
 */

import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { AUDIT_RECORD_HASH_KEY, Context, createMemoryErrorSink, createRequestScope, definePlugin, GatewayRuntime, TRACE_ID_KEY } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { AuditChain } from '@aifudogs/gateway-audit'
import { auditPlugin, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { buildGenAiSpan, defineGatewayServer } from '@aifudogs/gateway-http'
import type { GenAiSpan, GatewayServerOptions } from '@aifudogs/gateway-http'
import { dataPlaneFetch, entitledRegistry, testIdentity } from './helpers.ts'

/** The span attribute the exporter/consumer reads. */
const SPAN_HASH_ATTRIBUTE = 'gateway.audit_record_hash'

function request(): GatewayRequest {
  return {
    requestId: 'req-link',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'the prompt' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    route: { model: 'mock-chat', provider: 'mock' },
    usage: { inputTokens: 3, outputTokens: 6 },
  }
}

function mockDispatch(): GatewayServerOptions['dispatch'] {
  return async function* dispatch(): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'hello' }
    yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

interface RunningGateway {
  readonly base: string
  readonly runtime: GatewayRuntime
  readonly spans: GenAiSpan[]
  dispose(): Promise<void>
}

const running: RunningGateway[] = []
afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/** Boot a real data plane, capturing every request span the route emits. */
async function startGateway(plugins: (registry: ReturnType<typeof entitledRegistry>) => readonly GatewayPlugin[]): Promise<RunningGateway> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0, compression: 'gzip' })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of plugins(registry)) runtime.use(plugin)
  const spans: GenAiSpan[] = []
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: mockDispatch(),
    heartbeatMs: 5,
    spanSink: span => spans.push(span),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: RunningGateway = {
    base: `http://127.0.0.1:${port}`,
    runtime,
    spans,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

async function chat(base: string): Promise<Response> {
  return dataPlaneFetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

describe('the audit record hash on a GenAI span', () => {
  it('publishes the real chained hash to the scope and carries it on the span', async () => {
    const chain = new AuditChain({ clock: () => new Date('2026-11-19T00:00:00Z') })
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(auditPlugin({ chain }))
    await runtime.ready()
    const handle = await createRequestScope(ctx, {
      requestId: 'req-link',
      tenant: 'acme',
      principal: { tenant: 'acme', principalId: 'user-1', keyId: 'key-1', roles: [] },
    })
    try {
      await runtime.run(handle.scope, request(), ['audit'])
      const published = handle.scope.getData(AUDIT_RECORD_HASH_KEY)
      const expected = chain.records().at(-1)!.hash
      expect(published).toBe(expected)
      expect(chain.verify().valid).toBe(true)

      const span = buildGenAiSpan({
        traceId: 'trace-link',
        requestId: 'req-link',
        startedAt: '2026-11-19T00:00:00.000Z',
        durationMs: 10,
        model: 'mock-chat',
        ...(typeof published === 'string' ? { auditRecordHash: published } : {}),
      })
      expect(span.attributes[SPAN_HASH_ATTRIBUTE]).toBe(expected)
    } finally {
      await handle.dispose()
    }
  })

  it('omits the attribute when no audit record exists', () => {
    const span = buildGenAiSpan({
      traceId: 'trace-none',
      requestId: 'req-none',
      startedAt: '2026-11-19T00:00:00.000Z',
      durationMs: 1,
      model: 'mock-chat',
    })
    expect(span.attributes[SPAN_HASH_ATTRIBUTE]).toBeUndefined()
  })

  it('a served request span names the exact chained record, end to end', async () => {
    const chain = new AuditChain()
    const gateway = await startGateway(registry => [
      ...firstPartyPlugins({ identity: [testIdentity()], registry, audit: { chain } }),
    ])
    await gateway.runtime.ready()
    const res = await chat(gateway.base)
    expect(res.status).toBe(200)
    await res.text()

    expect(chain.records()).toHaveLength(1)
    expect(gateway.spans).toHaveLength(1)
    expect(gateway.spans[0]!.attributes[SPAN_HASH_ATTRIBUTE]).toBe(chain.records()[0]!.hash)
  })

  it('a served request with no audit chain carries no record-hash attribute', async () => {
    const gateway = await startGateway(registry => [
      ...firstPartyPlugins({ identity: [testIdentity()], registry }),
    ])
    await gateway.runtime.ready()
    const res = await chat(gateway.base)
    expect(res.status).toBe(200)
    await res.text()

    expect(gateway.spans).toHaveLength(1)
    expect(gateway.spans[0]!.attributes[SPAN_HASH_ATTRIBUTE]).toBeUndefined()
  })

  it('a real inbound trace id is carried on both the record and the span (D2)', async () => {
    const traceId = '0123456789abcdef0123456789abcdef'
    const chain = new AuditChain({ clock: () => new Date('2026-11-19T00:00:00Z') })
    const gateway = await startGateway(registry => [
      ...firstPartyPlugins({ identity: [testIdentity()], registry, audit: { chain } }),
    ])
    await gateway.runtime.ready()
    const res = await dataPlaneFetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        traceparent: `00-${traceId}-0123456789abcdef-01`,
      },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(200)
    await res.text()

    expect(chain.records()).toHaveLength(1)
    expect(chain.records()[0]!.event.traceId).toBe(traceId)
    expect(gateway.spans).toHaveLength(1)
    expect(gateway.spans[0]!.traceId).toBe(traceId)
  })

  it('omits a missing trace from both the record and the span (D2)', async () => {
    const chain = new AuditChain({ clock: () => new Date('2026-11-19T00:00:00Z') })
    const gateway = await startGateway(registry => [
      ...firstPartyPlugins({ identity: [testIdentity()], registry, audit: { chain } }),
      // `complete` runs before the `audit` phase and before the route builds
      // the span, so both producers see a scope with no trace id.
      definePlugin({
        name: 'test-clear-trace',
        phase: 'complete',
        apply(_ctx, hooks) {
          hooks.on('complete', (scope) => { scope.setData(TRACE_ID_KEY, undefined) })
        },
      }),
    ])
    await gateway.runtime.ready()
    const res = await chat(gateway.base)
    expect(res.status).toBe(200)
    await res.text()

    const requestId = res.headers.get('x-gateway-request-id')
    expect(requestId).toBeTruthy()
    expect(chain.records()).toHaveLength(1)
    expect(chain.records()[0]!.event.traceId).toBeUndefined()
    expect(gateway.spans).toHaveLength(1)
    expect(gateway.spans[0]!.traceId).toBeUndefined()
    // The request id is still the span id; it is never promoted to a trace id.
    expect(gateway.spans[0]!.spanId).toBe(requestId)
  })
})
