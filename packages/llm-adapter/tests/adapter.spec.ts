import { describe, expect, it } from 'vitest'
import { Context } from '@aifudogs/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk as HarnessChunk } from '@deepseek-ai/dsh-llm'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { GatewayLlmAdapter, registerGatewayLlmAdapter, swapProviderRoutes, toHarnessUsage } from '@aifudogs/gateway-llm-adapter'
import { ModelRegistry } from '@aifudogs/gateway-registry'

/**
 * The adapter bridge and the atomic route swap, proven
 * against a live `LlmRuntime`, not a stand-in: the adapter registers, appears
 * in the `llm/stream` waterfall, and yields harness-shaped chunks.
 */

/** A dispatch whose chunks the test supplies. */
function scripted(chunks: readonly StreamChunk[]): (request: GatewayRequest) => AsyncIterable<StreamChunk> {
  return async function* (request) {
    for (const chunk of chunks) {
      yield chunk
      void request
    }
  }
}

/** Collect a harness chunk stream. */
async function collect(source: AsyncIterable<HarnessChunk>): Promise<HarnessChunk[]> {
  const chunks: HarnessChunk[] = []
  for await (const chunk of source) chunks.push(chunk)
  return chunks
}

/** The minimal options a call needs. */
function options(provider = 'aifudogs'): GenerateOptions {
  return { provider, model: 'mock-chat', messages: [] }
}

describe('the gateway LlmAdapter', () => {
  it('registers with LlmRuntime and appears in llm/stream', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new GatewayLlmAdapter({
      dispatch: scripted([
        { type: 'text-delta', index: 0, text: 'hello' },
        { type: 'finish', reason: 'stop' },
      ]),
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
    })
    ctx.llm.registerAdapter(['aifudogs'], adapter)

    const seen: string[] = []
    ctx.on('llm/stream', async function* (incoming: GenerateOptions, next: () => AsyncIterable<HarnessChunk>) {
      seen.push(`${incoming.provider}/${incoming.model}`)
      yield* next()
    })

    const chunks = await collect(ctx.llm.stream(options()))
    expect(seen).toEqual(['aifudogs/mock-chat'])
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hello' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    await ctx.fiber.dispose()
  })

  it('emits usage before the terminal finish, even when the provider sends it after', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['aifudogs'], new GatewayLlmAdapter({
      dispatch: scripted([
        { type: 'text-delta', index: 0, text: 'x' },
        { type: 'finish', reason: 'stop' },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      ]),
      models: [],
    }))

    const chunks = await collect(ctx.llm.stream(options()))
    const usageAt = chunks.findIndex(chunk => chunk.type === 'usage')
    const finishAt = chunks.findIndex(chunk => chunk.type === 'finish')
    expect(usageAt).toBeGreaterThanOrEqual(0)
    expect(usageAt).toBeLessThan(finishAt)
    await ctx.fiber.dispose()
  })

  it('maps tool-call deltas into harness blocks', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['aifudogs'], new GatewayLlmAdapter({
      dispatch: scripted([
        { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' },
        { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '"x"}' },
        { type: 'finish', reason: 'tool-calls' },
      ]),
      models: [],
    }))

    const chunks = await collect(ctx.llm.stream(options()))
    const end = chunks.find(chunk => chunk.type === 'block-end')
    expect(end).toEqual({
      type: 'block-end',
      index: 2,
      block: { type: 'tool-call', id: 'call_1', name: 'search', arguments: '{"q":"x"}' },
    })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    await ctx.fiber.dispose()
  })

  it('advertises the registry models that support chat', async () => {
    const adapter = new GatewayLlmAdapter({
      dispatch: scripted([]),
      models: [
        { id: 'chat', capabilities: ['chat', 'vision'], targets: [{ provider: 'mock' }] },
        { id: 'embed', capabilities: ['embedding'], targets: [{ provider: 'mock' }] },
      ],
    })
    expect(await adapter.listModels('aifudogs')).toEqual([
      { provider: 'aifudogs', id: 'chat', name: 'chat', inputModalities: ['text', 'image'] },
    ])
  })

  it('maps canonical usage to the harness disjoint-count convention', () => {
    expect(toHarnessUsage({
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 60,
      totalTokens: 110,
    })).toEqual({
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 110,
      cacheReadTokens: 60,
    })
  })
})

describe('the atomic route swap', () => {
  it('registers the live registry and swaps routes on a new generation', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const registry = new ModelRegistry([
      { id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] },
    ], { providers: [{ id: 'mock', protocol: 'openai' }] })
    const bridge = registerGatewayLlmAdapter(ctx.llm, {
      dispatch: scripted([{ type: 'finish', reason: 'stop' }]),
      models: registry,
      registry,
    })

    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['mock'])
    expect(bridge.sync()).toBe(false)
    registry.applyBundle(
      [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'eu' }] }],
      { providers: [{ id: 'eu', protocol: 'openai' }] },
    )
    expect(bridge.sync()).toBe(true)
    // ModelRegistry retains previously declared providers for compatibility;
    // the bridge mirrors that committed provider set atomically.
    expect(ctx.llm.listProviders().map(provider => provider.id)).toEqual(['mock', 'eu'])
    await ctx.fiber.dispose()
  })

  it('replaces routes through registerAdapter(...).replace', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new GatewayLlmAdapter({
      dispatch: scripted([{ type: 'finish', reason: 'stop' }]),
      models: [],
    })
    const handle = ctx.llm.registerAdapter(['aifudogs'], adapter)

    swapProviderRoutes(handle, ['aifudogs', 'aifudogs-eu'])
    expect(ctx.llm.listProviders().map(provider => provider.id).sort())
      .toEqual(['aifudogs', 'aifudogs-eu'])
    await ctx.fiber.dispose()
  })

  it('leaves the previous generation fully intact when one target is invalid', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new GatewayLlmAdapter({
      dispatch: scripted([{ type: 'finish', reason: 'stop' }]),
      models: [],
    })
    const handle = ctx.llm.registerAdapter(['aifudogs'], adapter)

    // Another adapter already owns "other"; swapping "aifudogs" onto it must
    // be rejected as a whole, not partially applied.
    ctx.llm.registerAdapter(['other'], new GatewayLlmAdapter({
      dispatch: scripted([{ type: 'finish', reason: 'stop' }]),
      models: [],
    }))

    expect(() => swapProviderRoutes(handle, ['aifudogs-eu', 'other'])).toThrow()
    // The old route still serves.
    expect(ctx.llm.listProviders().map(provider => provider.id).sort()).toEqual(['aifudogs', 'other'])
    const chunks = await collect(ctx.llm.stream(options('aifudogs')))
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    await ctx.fiber.dispose()
  })

  it('rejects a duplicate route before asking the runtime', () => {
    const calls: string[][] = []
    const handle = Object.assign(() => {}, { replace: (providers: string[]) => { calls.push(providers) } })
    expect(() => swapProviderRoutes(handle, ['a', 'a'])).toThrow(/duplicated/)
    expect(calls).toEqual([])
  })

  it('rejects an empty route name', () => {
    const handle = Object.assign(() => {}, { replace: () => { /* not reached */ } })
    expect(() => swapProviderRoutes(handle, [''])).toThrow(/non-empty/)
  })
})
