// SPDX-License-Identifier: Apache-2.0
/**
 * The gated load suite against a **real local model**.
 *
 * The self-test proves the harness's arithmetic and its per-phase observation
 * over a synthetic dispatch. This suite proves the same harness against a live
 * OpenAI-compatible server through the whole gateway path — HTTP route, wire
 * codec, plugin runtime, provider adapter, SSE scanner — for a sustained run.
 *
 * It is gated so `pnpm test` stays fast and dependency-free:
 *
 *   AIFUDOGS_LOAD_E2E=1 \
 *   AIFUDOGS_LOCAL_LLM_URL=http://127.0.0.1:8000/v1 \
 *   AIFUDOGS_LOCAL_LLM_KEY=... \
 *   AIFUDOGS_LOCAL_LLM_MODEL=gemma-4-e4b-it-4bit \
 *   pnpm vitest run tests/integration/load-omlx.spec.ts
 *
 * With the flag set and no server answering, the suite **fails** rather than
 * skips: a load gate that silently passes because the model was missing is not
 * a gate. Without the flag it skips, mirroring `local-llm.spec.ts`.
 *
 * Knobs: `AIFUDOGS_LOAD_DURATION_SEC` (180), `AIFUDOGS_LOAD_CONCURRENCY` (8),
 * `AIFUDOGS_LOAD_MIN_REQUESTS` (100), `AIFUDOGS_LOAD_REPORT` (base path for
 * the JSON/Markdown artefacts) and `AIFUDOGS_LOAD_BASELINE`
 * (`data/benchmarks/load-omlx-baseline.json`, gitignored run output).
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import { createOpenAICompatibleDispatch, listProviderModels } from '@aifudogs/gateway-provider'
import type { RequestUsage } from '@aifudogs/gateway-core'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { apiKeyIdentity, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { AuditChain } from '@aifudogs/gateway-audit'
import { anchorAtFor } from '@aifudogs/gateway-budget'
import type { BudgetSnapshot } from '@aifudogs/gateway-budget'
import type { RateCard } from '@aifudogs/gateway-accounting'
import { PhaseAggregator, compareToBaseline, renderConsoleSummary, runLoad, writeReport } from './load/harness.ts'
import type { LoadConfig } from './load/harness.ts'

/** Whether the gated suite runs at all. */
const enabled = process.env.AIFUDOGS_LOAD_E2E === '1'

/** The upstream server; oMLX's default port is the plan's reference target. */
const upstreamUrl = process.env.AIFUDOGS_LOCAL_LLM_URL ?? 'http://127.0.0.1:8000/v1'

/** The upstream credential, when the server requires one. */
const upstreamKey = process.env.AIFUDOGS_LOCAL_LLM_KEY

/** The virtual key the load gateway admits. */
const LOAD_KEY = 'sk-gw-load-test'

/** The baseline file the gate compares against, when it exists. */
const baselinePath = process.env.AIFUDOGS_LOAD_BASELINE ?? 'data/benchmarks/load-omlx-baseline.json'

/** Model ids that are not chat models. */
const NOT_CHAT = /tts|asr|audio|ocr|whisper|music|demucs|embed|voice|sound|image|vl-ocr/i

/** Pick a chat model from a heterogeneous local catalogue. */
function pickChatModel(ids: readonly string[]): string | undefined {
  const configured = process.env.AIFUDOGS_LOCAL_LLM_MODEL
  if (configured !== undefined) return configured
  const chat = ids.filter(id => !NOT_CHAT.test(id))
  return chat.find(id => /gemma|qwen|llama|instruct|chat/i.test(id)) ?? chat[0]
}

interface LocalLlm {
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model: string
}

/** Probe the local server once, at module load, so the suite can skip. */
async function probeLocalLlm(): Promise<LocalLlm | null> {
  try {
    const models = await listProviderModels({
      baseUrl: upstreamUrl,
      ...(upstreamKey !== undefined
        ? {
          // The adapter resolves the credential itself through the core
          // injector; a probe without it would make a healthy keyed
          // server look absent.
          credential: {
            credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY',
            resolver: { async resolve() { return upstreamKey } },
          },
        }
        : {}),
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2_000) }),
    })
    const model = pickChatModel(models.map(entry => entry.id))
    if (model === undefined) return null
    return { baseUrl: upstreamUrl, ...(upstreamKey !== undefined ? { apiKey: upstreamKey } : {}), model }
  } catch {
    return null
  }
}

const local = enabled ? await probeLocalLlm() : null

/** Read an environment integer, falling back when it is absent or unusable. */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim().length === 0) return fallback
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

interface RunningGateway {
  readonly base: string
  readonly model: string
  readonly aggregator: PhaseAggregator
  readonly usage: RequestUsage[]
  dispose(): Promise<void>
}

/**
 * Boot the gateway against the local model server, with identity and spans.
 *
 * The composition root is the test's: a plaintext virtual key for admission,
 * the runtime's `spanSink` feeding the aggregator, and the provider's
 * OpenAI-compatible dispatch as the upstream.
 */
async function startGateway(target: LocalLlm): Promise<RunningGateway> {
  const aggregator = new PhaseAggregator()
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, {
    errorSink: createMemoryErrorSink(),
    spanSink: span => aggregator.recordSpan(span),
  })
  const registry = new ModelRegistry([{
    id: target.model,
    capabilities: ['chat'],
    targets: [{ provider: 'local', weight: 1 }],
  }], { providers: [{ id: 'local', protocol: 'openai' }] })
  // The real first-party set, not just identity: the report is only useful if
  // the phases it measures are the phases a deployment runs. Budget, pricing
  // and audit are wired with in-memory/test doubles so the `budget`, `complete`
  // and `audit` phases contribute rows without a control plane or price catalog.
  const nowIso = new Date().toISOString()
  const budgetSnapshot: BudgetSnapshot = {
    generation: 1,
    compiledAt: nowIso,
    timezones: { acme: 'UTC' },
    limits: [{
      id: 'load-limit',
      orgId: 'acme',
      targetKind: 'unit',
      targetId: 'acme',
      window: '5hour',
      warnMicros: 900_000_000,
      hardMicros: 1_000_000_000_000,
      anchorAt: anchorAtFor(new Date(Date.now() - 6 * 60 * 60 * 1_000)),
      createdAt: nowIso,
    }],
    exceptions: [],
  }
  const rateCard = (sku: string): RateCard => ({
    version: 'load-v1',
    validFrom: '2020-01-01T00:00:00.000Z',
    skus: {
      [sku]: {
        inputPer1M: 1,
        outputPer1M: 2,
        cacheReadPer1M: 0.5,
        cacheWritePer1M: 0.5,
      },
    },
  })
  const auditChain = new AuditChain({ mode: 'metadata_only' })
  for (const plugin of firstPartyPlugins({
    identity: [apiKeyIdentity({
      keys: [{ key: LOAD_KEY, tenant: 'acme', principalId: 'load', roles: ['admin'] }],
    })],
    registry,
    budget: {
      snapshot: () => budgetSnapshot,
      estimate: () => ({ micros: 1_000, tokens: 20 }),
      state: runtime.state,
    },
    pricing: {
      rateFor: sku => rateCard(sku),
      sourceFor: () => 'registry',
    },
    audit: { chain: auditChain, mode: 'metadata_only' },
  })) {
    runtime.use(plugin)
  }
  await runtime.ready()

  const dispatch = createOpenAICompatibleDispatch({
    baseUrl: target.baseUrl,
    // the adapter resolves the credential reference itself.
    ...(target.apiKey !== undefined
      ? {
        credential: {
          credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY',
          resolver: { async resolve() { return target.apiKey } },
        },
      }
      : {}),
    model: target.model,
    timeoutMs: 60_000,
  })
  const usage: RequestUsage[] = []
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch,
    onUsage: record => usage.push(record),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the load gateway did not bind a port')
  return {
    base: `http://127.0.0.1:${port}`,
    model: target.model,
    aggregator,
    usage,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
}

/** Wait until the usage sink settles, or give up after the grace window. */
async function settleUsage(gateway: RunningGateway, expected: number): Promise<void> {
  const deadline = Date.now() + 5_000
  while (gateway.usage.length < expected && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Parse the baseline file; an unreadable file yields an unusable baseline. */
async function readBaseline(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown
  } catch {
    return undefined
  }
}

describe.skipIf(!enabled)('the gateway under sustained load against a real local model', () => {
  const durationSec = envInt('AIFUDOGS_LOAD_DURATION_SEC', 180)
  const concurrency = Math.max(1, envInt('AIFUDOGS_LOAD_CONCURRENCY', 8))
  const minRequests = envInt('AIFUDOGS_LOAD_MIN_REQUESTS', 100)
  let gateway: RunningGateway | undefined

  beforeAll(async () => {
    if (!enabled) return
    if (local === null) {
      throw new Error(
        `AIFUDOGS_LOAD_E2E=1 but no OpenAI-compatible chat model answered at ${upstreamUrl}. `
        + 'Set AIFUDOGS_LOCAL_LLM_URL, AIFUDOGS_LOCAL_LLM_KEY and AIFUDOGS_LOCAL_LLM_MODEL '
        + 'to a live server (oMLX defaults to http://127.0.0.1:8000/v1).',
      )
    }
    gateway = await startGateway(local)
  })

  afterAll(async () => {
    if (gateway !== undefined) await gateway.dispose()
  })

  it(
    'sustains the configured concurrency without failures or degradation',
    async () => {
      if (gateway === undefined) throw new Error('the load suite booted no gateway')
      const config: LoadConfig = {
        baseUrl: gateway.base,
        apiKey: LOAD_KEY,
        model: gateway.model,
        durationMs: durationSec * 1_000,
        concurrency,
        minRequests,
        prompt: 'Reply with exactly the word: pong',
      }

      const result = await runLoad(config, gateway.aggregator)
      const summary = gateway.aggregator.summary()
      // The artefacts are written *before* the assertions so a red run leaves
      // its evidence on disk.
      const report = await writeReport(summary, config, process.env.AIFUDOGS_LOAD_REPORT)
      console.info(renderConsoleSummary(summary))
      console.info(`[load] report: ${report.json} / ${report.markdown}`)

      expect(result.completed).toBeGreaterThanOrEqual(minRequests)
      expect(result.failed).toBe(0)
      expect(result.validationFailures).toBe(0)
      expect(result.completed + result.failed).toBe(result.requests)
      expect(summary.cleanRate).toBeGreaterThanOrEqual(0.99)

      await settleUsage(gateway, result.completed)
      expect(gateway.usage).toHaveLength(result.completed)
      const totalTokens = gateway.usage.reduce(
        (total, record) => total + (record.usage.totalTokens ?? record.usage.inputTokens + record.usage.outputTokens),
        0,
      )
      expect(totalTokens).toBeGreaterThan(0)

      const observed = new Set(summary.phases.map(row => `${row.plugin}/${row.phase}`))
      for (const expected of [
        'budget.limits/budget',
        'budget.limits/complete',
        'pricing.rate-card/complete',
        'audit.chain/audit',
      ]) {
        expect(observed, `the report must cover ${expected}`).toContain(expected)
      }

      for (const row of summary.phases) {
        expect(row.outcome, `${row.plugin}/${row.phase}`).toBe('ok')
      }
      expect(summary.requestLatency.p90).toBeLessThan(30_000)
      expect(summary.heapDeltaBytes).toBeLessThan(512 * 1024 * 1024)

      if (existsSync(baselinePath)) {
        const baseline = await readBaseline(baselinePath)
        expect(compareToBaseline(summary, baseline), `baseline ${baselinePath}`).toEqual([])
      }
    },
    (durationSec + 60) * 1_000,
  )
})
