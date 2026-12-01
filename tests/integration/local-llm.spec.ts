import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import { createOpenAICompatibleDispatch, listProviderModels } from '@aifudogs/gateway-provider'
import type { RequestUsage } from '@aifudogs/gateway-core'
import { GatewayLlmAdapter } from '@aifudogs/gateway-llm-adapter'
import { apiKeyIdentity, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ModelRegistry } from '@aifudogs/gateway-registry'

/**
 * The gateway against a **real local LLM**.
 *
 * This is the partial integration test that proves the provider adapters:
 * the whole path — HTTP route, wire codec, plugin runtime phases, the
 * OpenAI-compatible adapter, the SSE scanner — runs against a live model
 * server rather than a mock.
 *
 * It skips when no local server answers. Point it at one with:
 *
 *   AIFUDOGS_LOCAL_LLM_URL=http://127.0.0.1:8000/v1 \
 *   AIFUDOGS_LOCAL_LLM_KEY=... \
 *   AIFUDOGS_LOCAL_LLM_MODEL=gemma-4-e4b-it-4bit \
 *   pnpm test
 *
 * The default target is oMLX on its default port. A server whose
 * `/v1/models` returns no chat model is treated
 * as absent, so a TTS-only deployment does not fail the suite.
 */

const baseUrl = process.env.AIFUDOGS_LOCAL_LLM_URL ?? 'http://127.0.0.1:8000/v1'
const apiKey = process.env.AIFUDOGS_LOCAL_LLM_KEY

/**
 * The credential the harness's gateway admits (D31: the gateway has no
 * anonymous mode, so a data-plane request without one is `401`).
 *
 * The key's authority is its entitlement, not a role (v3 §3.1), so it names the
 * address the harness's registry serves and the operations the tests perform.
 */
const GATEWAY_KEY = 'sk-gw-local-llm-test'
const GATEWAY_TENANT = 'local-llm'

/**
 * The gateway model id for one served model.
 *
 * A gateway model id is one lower-case, slash-free segment because it is the
 * second half of every model address (v3 §1.1). A local catalogue's served
 * names are not constrained that way, so the harness slugs them and keeps the
 * vendor's name on the target (`servedModelOf`), which is what the dispatcher
 * dials and the ledger records.
 * @param served - the vendor's model id.
 * @returns the addressable gateway id.
 */
function gatewayModelIdOf(served: string): string {
  const slug = served.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '')
  return slug.length > 0 ? slug : 'local-chat'
}

/** The address the registry exposes: `<provider>/<gateway model id>`. */
const addressOf = (served: string): string => `local/${gatewayModelIdOf(served)}`
/** The headers every data-plane request carries. */
const authHeaders = { authorization: `Bearer ${GATEWAY_KEY}` } as const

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
      baseUrl,
      // A credential *reference* plus a resolver; `apiKey` is not an option on
      // this call, so passing one left the probe unauthenticated and the whole
      // suite skipped against a server that gates its model list.
      ...(apiKey !== undefined
        ? {
          credential: {
            credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY',
            resolver: { async resolve() { return apiKey } },
          },
        }
        : {}),
      fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2_000) }),
    })
    const model = pickChatModel(models.map(entry => entry.id))
    if (model === undefined) return null
    return { baseUrl, ...(apiKey !== undefined ? { apiKey } : {}), model }
  } catch {
    return null
  }
}

const local = await probeLocalLlm()

const running: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/** Boot the gateway against the local model server. */
async function startGateway(target: LocalLlm): Promise<{ base: string; runtime: GatewayRuntime; usage: RequestUsage[] }> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  // The model's one home. A direct `<provider>/<model>` ref is legal only while
  // a virtual model declares its pair (v3 §3.2.1), so the one-model catalogue
  // also declares the VM that reviews it.
  const registry = new ModelRegistry()
  const modelId = gatewayModelIdOf(target.model)
  registry.applyBundle([{
    id: modelId,
    capabilities: ['chat'],
    targets: [{ provider: 'local', model: target.model, weight: 1 }],
  }], {
    providers: [{ id: 'local', protocol: 'openai' }],
    virtualModels: [{ id: 'local-models', models: [{ model: modelId }] }],
  })
  for (const plugin of firstPartyPlugins({
    identity: [apiKeyIdentity({
      keys: [{
        key: GATEWAY_KEY,
        tenant: GATEWAY_TENANT,
        models: [addressOf(target.model)],
        operations: ['chat:complete', 'models:list'],
      }],
    })],
    registry,
  })) {
    runtime.use(plugin)
  }
  await runtime.ready()
  const dispatch = createOpenAICompatibleDispatch({
    baseUrl: target.baseUrl,
    // the real path resolves a credential *reference*, not a value.
    ...(target.apiKey !== undefined
      ? { credential: { credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY', resolver: { async resolve() { return target.apiKey } } } }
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
  if (port === undefined) throw new Error('the gateway did not bind a port')
  running.push({
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  })
  return { base: `http://127.0.0.1:${port}`, runtime, usage }
}

/** A request the local model answers predictably. */
const prompt = 'Reply with exactly the word: pong'

describe.skipIf(local === null)('the gateway against a real local LLM', () => {
  it(
    'answers a non-streaming completion through the whole pipeline',
    async () => {
      const gateway = await startGateway(local!)
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders, 'x-request-id': 'local-1' },
        body: JSON.stringify({
          model: addressOf(local!.model),
          messages: [{ role: 'user', content: prompt }],
        }),
      })

      expect(response.status).toBe(200)
      expect(response.headers.get('x-request-id')).toBe('local-1')
      const body = await response.json() as {
        choices: Array<{ message: { content: string } }>
        usage: { total_tokens: number }
      }
      expect(body.choices[0]?.message.content.toLowerCase()).toContain('pong')
      // The provider's usage block is authoritative (AP3); it must survive
      // the adapter's mapping and the codec's rendering.
      expect(body.usage.total_tokens).toBeGreaterThan(0)

      // the usage record carries the provider's block and is not a
      // pre-flight estimate; the request completed normally.
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(gateway.usage[0]).toMatchObject({
        model: local!.model,
        estimated: false,
        aborted: false,
        terminatedByGuardrail: false,
        outcome: 'completed',
      })
      expect(gateway.usage[0]!.usage.totalTokens).toBeGreaterThan(0)
    },
    60_000,
  )

  it(
    'streams a completion with real incremental frames',
    async () => {
      const gateway = await startGateway(local!)
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          model: addressOf(local!.model),
          messages: [{ role: 'user', content: 'Count from one to three.' }],
          stream: true,
        }),
      })

      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('text/event-stream')
      expect(response.headers.get('x-accel-buffering')).toBe('no')
      expect(response.headers.get('content-encoding')).toBeNull()

      const text = await response.text()
      const frames = text.split('\n\n').filter(frame => frame.startsWith('data: '))
      expect(frames.length).toBeGreaterThan(1)
      expect(text).toContain('chat.completion.chunk')
      expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true)

      // At least one frame must carry content, proving the stream is not a
      // lump delivered at the end.
      const content = frames
        .filter(frame => frame !== 'data: [DONE]')
        .map(frame => JSON.parse(frame.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> })
        .map(parsed => parsed.choices?.[0]?.delta?.content ?? '')
        .join('')
      expect(content.length).toBeGreaterThan(0)
    },
    60_000,
  )

  it(
    'cancels the upstream call when the client disconnects',
    async () => {
      const gateway = await startGateway(local!)
      const controller = new AbortController()
      const response = await fetch(`${gateway.base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify({
          model: addressOf(local!.model),
          messages: [{ role: 'user', content: 'Write a very long essay.' }],
          stream: true,
        }),
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      // Read one chunk, then hang up. The server's `res.on('close')` aborts
      // the upstream; the assertion here is that the hang-up does not crash
      // the gateway and the next request still works.
      const reader = response.body?.getReader()
      await reader?.read()
      controller.abort()
      await reader?.cancel().catch(() => {})

      const health = await fetch(`${gateway.base}/healthz`)
      expect(health.status).toBe(200)
    },
    60_000,
  )

  it(
    'appears in llm/stream and answers through dsh-llm',
    async () => {
      const ctx = new Context()
      await ctx.plugin(LlmRuntime)
      const dispatch = createOpenAICompatibleDispatch({
        baseUrl: local!.baseUrl,
        ...(local!.apiKey !== undefined
          ? { credential: { credentialRef: 'AIFUDOGS_LOCAL_LLM_KEY', resolver: { async resolve() { return local!.apiKey } } } }
          : {}),
        model: local!.model,
        timeoutMs: 60_000,
      })
      const adapter = new GatewayLlmAdapter({
        dispatch,
        models: [{
          id: local!.model,
          capabilities: ['chat'],
          targets: [{ provider: 'local', weight: 1 }],
        }],
      })
      ctx.llm.registerAdapter(['aifudogs'], adapter)

      const chunks: Array<Record<string, unknown>> = []
      for await (const chunk of ctx.llm.stream({
        provider: 'aifudogs',
        model: local!.model,
        messages: [createUserMessage({
          content: [{ type: 'text', text: 'Reply with exactly the word: pong' }],
          source: { kind: 'user' },
        })],
      })) {
        chunks.push(chunk as unknown as Record<string, unknown>)
      }

      const text = chunks
        .filter(chunk => chunk.type === 'text-delta')
        .map(chunk => String(chunk.text))
        .join('')
      expect(text.toLowerCase()).toContain('pong')
      expect(chunks.find(chunk => chunk.type === 'usage')).toBeDefined()
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
      await ctx.fiber.dispose()
    },
    60_000,
  )

  it('lists only the models the server was configured with', async () => {
    const gateway = await startGateway(local!)
    const response = await fetch(`${gateway.base}/v1/models`, { headers: authHeaders })
    expect(response.status).toBe(200)
    const body = await response.json() as { data: Array<{ id: string }> }
    // The list carries the addresses the key may call: the pinned
    // `<provider>/<model>` form, because the key holds the direct ref and not
    // the virtual model (v3 §4.1).
    expect(body.data.map(model => model.id)).toEqual([addressOf(local!.model)])
  })
})
