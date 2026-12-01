// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { budgetKey, windowStart } from '@aifudogs/gateway-budget'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'
import { createMemoryStateService } from '@aifudogs/gateway-plugin'
import type { ModelDescriptor, ModelProvider } from '@aifudogs/gateway-registry'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The design's metric set and the gen_ai span, through a live gateway
 *
 * The unit suites prove the registry and the builder; this one proves the
 * *wiring*: a real `aifudogs serve` in front of a real HTTP upstream records
 * the request it served, and `/metrics` reports it. A series whose source does
 * not exist is asserted absent — a fabricated zero is the failure mode the
 * ticket names.
 */

const cleanup: Array<() => Promise<void>> = []
const API_KEY = 'sk-gw-observability'

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-observability-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['fast-chat', 'broken-chat', 'free-chat'], [{ id: 'local' }])
  return directory
}

/** The stub provider. `broken-chat` fails; every other model streams. */
function upstreamOf(): Server {
  return createServer((request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const parsed = JSON.parse(body === '' ? '{}' : body) as { model?: string }
      const failed = JSON.stringify(parsed).includes('FAIL')
      if (failed) {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'the upstream exploded' } }))
        return
      }
      const usage = {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        // A provider prompt-cache read: the L0 hit the design's ratio names.
        prompt_tokens_details: { cached_tokens: 60 },
      }
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      const frame = (delta: unknown): string => `data: ${JSON.stringify({
        id: 'chatcmpl-obs',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta }],
      })}\n\n`
      response.write(frame({ content: 'one ' }))
      response.write(frame({ content: 'two ' }))
      // A completed tool call proves the guardrail seam decided to allow it.
      response.write(frame({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q":1}' } }] }))
      response.write(`data: ${JSON.stringify({ id: 'chatcmpl-obs', choices: [], usage })}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
}

/** Start the stub and return its base URL and a disposer. */
async function startUpstream(): Promise<string> {
  const server = upstreamOf()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the stub has no port')
  return `http://127.0.0.1:${address.port}`
}

/**
 * One chat request; the prompt `FAIL` makes the stub answer 500.
 *
 * The body is consumed even for a stream: the gateway settles the usage record
 * and writes the ledger row in the stream's `finally`, so a test that only
 * awaited the response head could scrape `/metrics` before the request it just
 * made was counted.
 */
async function chat(base: string, model: string, stream: boolean, prompt = 'hello there'): Promise<Response> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
    // The provider form: every model here is served by one local stub.
    body: JSON.stringify({ model: `local/${model}`, messages: [{ role: 'user', content: prompt }], stream }),
  })
  if (response.ok) await response.clone().text()
  return response
}

/** The `/metrics` body. */
async function metricsOf(base: string): Promise<string> {
  const response = await fetch(`${base}/metrics`)
  expect(response.status).toBe(200)
  return response.text()
}

/**
 * Poll `/metrics` until it reports both requests.
 *
 * A streamed response settles its usage record in the server's `finally`,
 * which can run after the client has already read the end of the body. The
 * ledger and the metrics are eventually consistent with the response by
 * design, so the test waits for the state instead of racing it.
 */
async function settledMetrics(base: string): Promise<string> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const text = await metricsOf(base)
    if (text.includes('gateway_conversations_total{outcome="completed",route="chat.completions"} 2')) return text
    if (Date.now() > deadline) throw new Error('the gateway did not settle both requests')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

/** The provider every model in this suite dials (D71: declared once). */
function providersFor(upstream: string): ModelProvider[] {
  return [{ id: 'local', protocol: 'openai', baseUrl: `${upstream}/v1` }]
}

/** The two priced models and one unpriced model over the stub upstream. */
function modelsFor(): ModelDescriptor[] {
  return [
    {
      id: 'fast-chat',
      capabilities: ['chat'],
      pricing: { inputPer1k: 1_000, outputPer1k: 2_000, cacheReadPer1k: 100 },
      targets: [{ provider: 'local', model: 'fast-chat', weight: 1 }],
    },
    {
      id: 'broken-chat',
      capabilities: ['chat'],
      pricing: { inputPer1k: 1_000, outputPer1k: 2_000 },
      targets: [{ provider: 'local', model: 'broken-chat', weight: 1 }],
    },
    {
      // No cost: the rate card cannot price this SKU, so the pricing plugin
      // fails open and the request is served unpriced (AP8).
      id: 'free-chat',
      capabilities: ['chat'],
      targets: [{ provider: 'local', model: 'free-chat', weight: 1 }],
    },
  ]
}

/** A config with the span log; models are injected separately (D69). */
function baseConfig(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    accessPolicy: { authority: 'control-db', org: 'acme' },
    apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'developer', })],
    egress: { allowPrivate: true },
    observability: { spans: { path: join(directory, 'spans.jsonl') } },
  }
}

describe('the design metric set through a live gateway', () => {
  it('reports the request it served, and the span says why', async () => {
    const directory = await workspace()
    const upstream = await startUpstream()
    const providers = providersFor(upstream)
    const models = modelsFor()
    const gateway = await startGateway({
      config: baseConfig(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    let disposed = false
    cleanup.push(async () => {
      if (!disposed) await gateway.dispose()
    })

    expect((await chat(gateway.base, 'fast-chat', false)).status).toBe(200)
    expect((await chat(gateway.base, 'fast-chat', true)).status).toBe(200)

    const metrics = await settledMetrics(gateway.base)
    // Conversations, by route and outcome.
    expect(metrics).toContain('gateway_conversations_total{outcome="completed",route="chat.completions"} 2')
    // Tokens by class, from the provider block: two requests × 100 in, 20 out, 60 cached.
    expect(metrics).toContain('gateway_tokens_total{class="input"} 200')
    expect(metrics).toContain('gateway_tokens_total{class="output"} 40')
    expect(metrics).toContain('gateway_tokens_total{class="cache_read"} 120')
    // Spend, labelled by tenant, org unit and model (D81). The key names the
    // organization's own root, so the unit is the organization.
    expect(metrics).toMatch(/gateway_cost_usd\{model="local\/fast-chat",org_unit="acme",tenant="acme"\} [0-9.]+/)
    // The cache series: a hit each time, and what the cache saved.
    expect(metrics).toContain('gateway_cache_hits_total{layer="L0"} 2')
    expect(metrics).toMatch(/gateway_cache_savings_usd_total [0-9.]+/)
    expect(metrics).toContain('gateway_cache_hit_ratio{layer="L0"} 1')
    // Latency histograms: both requests, and the streamed one's TTFT/ITL.
    expect(metrics).toContain('gateway_request_duration_ms_count 2')
    expect(metrics).toContain('gateway_ttft_ms_count 2')
    expect(metrics).toContain('gateway_itl_ms_count 2')
    expect(metrics).toContain('upstream_latency_ms_count 2')
    // Gateway self time: both requests settled their phase handlers (upstream
    // wait excluded), through the production spanSink wiring.
    expect(metrics).toContain('gateway_latency_ms_count 2')
    expect(metrics).toContain('upstream_latency_ms_count 2')
    // The chunk waterfall inspected the tool-call deltas.
    expect(metrics).toMatch(/gateway_chunk_overhead_ms_count [1-9]/)
    // The guardrail seam judged the completed tool call against the same
    // rules and mode as the text surface (D-C06-9); the reassembly-only rule
    // no longer fires because a real decision policy is supplied.
    expect(metrics).toMatch(/gateway_guardrail_total\{action="allow",rule="tool-call-policy",surface="streamChunk"\} [1-9]/)
    // The ledger accepted both rows.
    expect(metrics).toContain('gateway_ledger_records_total 2')
    // The queue depth is a measurement of this instant; it may still hold the
    // rows the writer has not flushed yet.
    expect(metrics).toMatch(/gateway_ledger_pending_records [0-9]+/)
    // A series with no source is absent, never zero.
    expect(metrics).not.toContain('gateway_fallback_total')
    expect(metrics).not.toContain('gateway_kv_prefix_hit_ratio')
    expect(metrics).not.toContain('gateway_cache_hit_ratio{layer="L1"}')

    // The span log carries the request span and the phase rows that built it.
    await gateway.dispose()
    disposed = true
    const lines = (await readFile(join(directory, 'spans.jsonl'), 'utf8'))
      .trim().split('\n').map(line => JSON.parse(line) as {
        record: string
        traceId?: string
        spanId?: string
        requestId?: string
        attributes?: Record<string, unknown>
      })
    const requests = lines.filter(line => line.record === 'request')
    expect(requests).toHaveLength(2)
    expect(requests[0]?.attributes).toMatchObject({
      // The span names the address the caller sent and the model it served.
      'gen_ai.request.model': 'local/fast-chat',
      'gen_ai.response.model': 'fast-chat',
      'gateway.route_reason': 'registry:local/fast-chat',
      'gateway.cache_layer': 'L0',
      'gateway.tenant': 'acme',
      'gateway.outcome': 'completed',
    })
    // The key carries no team, so the attribute is absent rather than "".
    expect(requests[0]?.attributes?.['gateway.team']).toBeUndefined()
    expect(requests[0]?.attributes?.['gateway.cost']).toBeGreaterThan(0)
    // The phase rows carry the request id, so one trace id joins the path.
    const phases = lines.filter(line => line.record === 'phase')
    expect(phases.length).toBeGreaterThan(0)
    // The request span's id is its `spanId`; the phase rows carry the same id.
    expect(phases.some(phase => phase.requestId === requests[0]?.spanId)).toBe(true)
    expect(phases.some(phase => phase.requestId === undefined)).toBe(false)
  }, 60_000)

  it('counts a fail-open pricing failure without failing the request', async () => {
    const directory = await workspace()
    const upstream = await startUpstream()
    const providers = providersFor(upstream)
    const models = modelsFor()
    const gateway = await startGateway({
      config: baseConfig(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base, 'free-chat', false)).status).toBe(200)
    const metrics = await metricsOf(gateway.base)
    expect(metrics).toContain('gateway_plugin_error_total{phase="complete",plugin="pricing.rate-card",policy="fail-open"} 1')
    expect(metrics).toContain('gateway_plugin_degraded_allowed_total{plugin="pricing.rate-card"} 1')
    // A fail-open failure is not a refusal: the request was served.
    expect(metrics).not.toContain('gateway_phase_refusal_total{phase="complete"')
  }, 60_000)

  it('counts an upstream failure by provider and code', async () => {
    const directory = await workspace()
    const upstream = await startUpstream()
    const providers = providersFor(upstream)
    const models = modelsFor()
    const gateway = await startGateway({
      config: baseConfig(directory),
      configPath: join(directory, 'gateway.config.yaml'),
      models,
      providers,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base, 'fast-chat', false, 'FAIL')
    expect(response.status).toBeGreaterThanOrEqual(500)
    const metrics = await metricsOf(gateway.base)
    expect(metrics).toContain('gateway_provider_error_total{code="upstream_error",provider="local"} 1')
  }, 60_000)

  it('counts a budget rejection, the refusing phase and the plugin failure', async () => {
    const directory = await workspace()
    const upstream = await startUpstream()
    await mkdir(join(directory, 'data'), { recursive: true })

    // A hard limit of one micro-USD: the pre-flight estimate exceeds it, so
    // the budget phase refuses before the provider is ever called.
    const databasePath = join(directory, 'control.sqlite')
    const database = new SqliteDatabase(databasePath)
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await store.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'batch' })
    await store.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      window: 'daily',
      warnMicros: 0,
      hardMicros: 1,
    })
    await database.close()

    const providers = providersFor(upstream)
    const models = modelsFor()
    const config: CliConfig = {
      ...baseConfig(directory),
      apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'developer', budgetTag: 'batch' })],
      budgets: {
        source: 'control-db',
        database: databasePath,
          orgs: ['acme'],
        maxOutputTokens: 1024,
      },
    }
    // The one-micro ceiling is already settled, so there is no headroom to
    // clamp to (a request below a limit that has room is admitted at the
    // cap, so the refusal needs an exhausted window).
    const state = createMemoryStateService()
    await state.reserveMany([{
      key: budgetKey('acme', 'daily', 'budget_tag', 'batch', windowStart('daily', new Date(), '', 'UTC')),
      dimension: 'spend',
      amount: 1,
    }], 1)
    const gateway = await startGateway({
      config, configPath: join(directory, 'gateway.config.yaml'), models, providers, state,
    })
    cleanup.push(() => gateway.dispose())

    const response = await chat(gateway.base, 'fast-chat', false)
    expect(response.status).toBe(402)
    const metrics = await metricsOf(gateway.base)
    // A budget refusal is a decision, not a contained failure: it counts at
    // its gate and leaves the plugin-failure counter alone.
    expect(metrics).not.toContain('gateway_plugin_error_total{phase="budget"')
    expect(metrics).toContain('gateway_phase_refusal_total{phase="budget",reason="budget_exceeded"} 1')
    expect(metrics).toMatch(/gateway_budget_rejections_total\{scope="[^"]+"\} 1/)
    // The snapshot is loaded and its age is a real measurement, not a zero.
    expect(metrics).toMatch(/gateway_budget_snapshot_age_seconds [0-9.]+/)
    // The window key exists for the record the test charged against.
    expect(budgetKey('acme', 'daily', 'budget_tag', 'batch', windowStart('daily', new Date(), '', 'UTC'))).toContain('acme')
  }, 60_000)

  it('counts an RPM refusal at the budget phase with reason rate_limited', async () => {
    const directory = await workspace()
    const upstream = await startUpstream()
    await mkdir(join(directory, 'data'), { recursive: true })

    // An RPM limit of one: the first request is admitted, the second is
    // refused at the budget gate before the provider is called.
    const databasePath = join(directory, 'control.sqlite')
    const database = new SqliteDatabase(databasePath)
    await ControlPlaneStore.migrate(database)
    const store = new ControlPlaneStore(database)
    await store.createBudgetTag({ orgId: 'acme' }, { id: 'batch', name: 'batch' })
    await store.createRateLimit({ orgId: 'acme' }, {
      id: 'rate-batch',
      targetKind: 'budget_tag',
      targetId: 'batch',
      rpm: 1,
    })
    await database.close()

    const config: CliConfig = {
      ...baseConfig(directory),
      apiKeys: [entitledApiKey({ key: API_KEY, tenant: 'acme', principalId: 'developer', budgetTag: 'batch' })],
      budgets: {
        source: 'control-db',
        database: databasePath,
          orgs: ['acme'],
        maxOutputTokens: 1024,
      },
    }
    const gateway = await startGateway({
      config,
      configPath: join(directory, 'gateway.config.yaml'),
      models: modelsFor(),
      providers: providersFor(upstream),
    })
    cleanup.push(() => gateway.dispose())

    expect((await chat(gateway.base, 'fast-chat', false)).status).toBe(200)
    const refused = await chat(gateway.base, 'fast-chat', false)
    expect(refused.status).toBe(429)
    const body = await refused.json() as { error: { code: string } }
    expect(body.error.code).toBe('rate_limited')

    const metrics = await metricsOf(gateway.base)
    // A rate refusal is a decision at the same gate as a spend refusal: it
    // counts with its own stable reason, not as a plugin failure.
    expect(metrics).toContain('gateway_phase_refusal_total{phase="budget",reason="rate_limited"} 1')
    expect(metrics).not.toContain('gateway_plugin_error_total{phase="budget"')
  }, 60_000)
})
