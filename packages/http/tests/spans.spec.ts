// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { JsonlSpanExporter, buildGenAiSpan, createMemorySpanExporter, spanOfRequest } from '@aifudogs/gateway-http'
import type { GatewayRequest } from '@aifudogs/gateway-core'

/** / D42: the gen_ai span carries what no instrumentation library can. */

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('the gen_ai span builder', () => {
  it('carries the route reason, the cache layer and the cost', () => {
    const span = buildGenAiSpan({
      traceId: 'trace-1',
      requestId: 'req-1',
      startedAt: '2026-11-12T00:00:00.000Z',
      durationMs: 120,
      model: 'fast-chat',
      route: { model: 'upstream-fast', provider: 'local', reason: 'registry:fast-chat' },
      principal: { tenant: 'acme', orgUnitId: 'research' },
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 60 },
      cacheLayer: 'L0',
      costMicros: 2_500_000,
      rateCardVersion: 'card-7',
      policyVersion: '4',
      finishReasons: ['stop'],
      outcome: 'completed',
    })

    expect(span.name).toBe('gen_ai.chat.local')
    expect(span.kind).toBe('server')
    expect(span.traceId).toBe('trace-1')
    expect(span.spanId).toBe('req-1')
    expect(span.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'fast-chat',
      'gen_ai.response.model': 'upstream-fast',
      'gen_ai.system': 'local',
      'gen_ai.usage.input_tokens': 100,
      'gen_ai.usage.output_tokens': 20,
      'gen_ai.usage.cached_tokens': 60,
      'gen_ai.response.finish_reasons': 'stop',
      'gateway.route_reason': 'registry:fast-chat',
      'gateway.cache_layer': 'L0',
      'gateway.cache_hit': true,
      'gateway.cost_micros': 2_500_000,
      'gateway.cost': 2.5,
      'gateway.rate_card_version': 'card-7',
      'gateway.policy_version': '4',
      'gateway.tenant': 'acme',
      'gateway.org_unit': 'research',
      'gateway.outcome': 'completed',
    })
  })

  it('omits a fact it was not given rather than inventing one', () => {
    const span = buildGenAiSpan({
      traceId: 'trace-1',
      requestId: 'req-1',
      startedAt: '2026-11-12T00:00:00.000Z',
      durationMs: 1,
      model: 'fast-chat',
    })
    expect(span.attributes['gateway.cost']).toBeUndefined()
    expect(span.attributes['gateway.route_reason']).toBeUndefined()
    expect(span.attributes['gateway.tenant']).toBeUndefined()
    expect(span.attributes['gen_ai.system']).toBeUndefined()
    expect(span.name).toBe('gen_ai.chat.gateway')
  })

  it('builds from the canonical request', () => {
    const request: GatewayRequest = {
      requestId: 'req-2',
      model: 'fast-chat',
      messages: [],
      stream: true,
      route: { model: 'upstream-fast', provider: 'local', reason: 'registry:fast-chat' },
      usage: { inputTokens: 5, outputTokens: 2 },
      metadata: new Map(),
    }
    const span = spanOfRequest(request, {
      traceId: 'trace-2',
      requestId: request.requestId,
      startedAt: '2026-11-12T00:00:00.000Z',
      durationMs: 10,
      model: request.model,
    })
    expect(span.attributes['gen_ai.response.model']).toBe('upstream-fast')
    expect(span.attributes['gen_ai.usage.input_tokens']).toBe(5)
  })
})

describe('the JSON exporter', () => {
  it('writes one NDJSON line per request and per phase span', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-spans-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    const path = join(directory, 'spans.jsonl')
    const exporter = new JsonlSpanExporter({ path })
    exporter.export(buildGenAiSpan({
      traceId: 'trace-1',
      requestId: 'req-1',
      startedAt: '2026-11-12T00:00:00.000Z',
      durationMs: 10,
      model: 'm1',
    }))
    exporter.exportPhase({
      plugin: 'route.registry',
      phase: 'route',
      requestId: 'req-1',
      durationMs: 1,
      outcome: 'ok',
      at: '2026-11-12T00:00:00.010Z',
    })
    await exporter.close()

    const lines = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
      record: string
      traceId?: string
      requestId?: string
      attributes?: Record<string, unknown>
    })
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ record: 'request', traceId: 'trace-1' })
    expect(lines[0]?.attributes?.['gen_ai.request.model']).toBe('m1')
    expect(lines[1]).toMatchObject({ record: 'phase', plugin: 'route.registry', requestId: 'req-1' })
  })

  it('keeps the request id on a phase row, so one id joins the trace', () => {
    const exporter = createMemorySpanExporter()
    exporter.exportPhase({
      plugin: 'budget.limits',
      phase: 'budget',
      requestId: 'req-9',
      durationMs: 2,
      outcome: 'fail-open',
      at: '2026-11-12T00:00:00.000Z',
    })
    expect(exporter.phases[0]?.requestId).toBe('req-9')
  })
})
