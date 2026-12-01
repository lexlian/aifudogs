// SPDX-License-Identifier: Apache-2.0
/**
 * The first-party `LlmAdapter` bridge.
 *
 * The gateway has its own canonical request and chunk vocabulary. The
 * harness's `dsh-llm` service has another. This adapter is the only place the
 * two meet: it maps a `GenerateOptions` into a canonical `GatewayRequest`,
 * dispatches through the gateway's `UpstreamDispatch` seam, and maps the
 * canonical chunks back into `dsh-llm`'s block-oriented stream.
 *
 * Registering it with `ctx.llm.registerAdapter(['aifudogs'], adapter)` makes
 * the gateway appear in the `llm/stream` waterfall exactly like a native
 * provider. The registration handle's `replace()` is the atomic route swap
 * : the runtime validates the whole next route set before committing,
 * so one conflicting route leaves the previous generation intact.
 */

import { randomUUID } from 'node:crypto'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  FinishReason,
  GenerateOptions,
  LlmFailure,
  LlmModelInfo,
  LlmResolvedModelInfo,
  RequestMessage,
  StreamChunk as HarnessChunk,
  TokenUsage as HarnessUsage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  ChatMessage,
  GatewayRequest,
  StreamChunk,
  TokenUsage,
} from '@aifudogs/gateway-core'
import type { ModelDescriptor, ModelRegistry } from '@aifudogs/gateway-registry'

/** The dispatch seam, structurally matching `@aifudogs/gateway-http`. */
export type GatewayDispatch = (
  request: GatewayRequest,
  scope: { readonly requestId: string },
  signal?: AbortSignal,
) => AsyncIterable<StreamChunk>

/** What the adapter is built with. */
export interface GatewayLlmAdapterOptions {
  /** The gateway's provider dispatch. */
  readonly dispatch: GatewayDispatch
  /** The registry whose descriptors the adapter advertises, or a fixed list. */
  readonly models: ModelRegistry | readonly ModelDescriptor[]
  /** The request-id minter; injected for deterministic tests. */
  readonly requestId?: () => string
}

/** The live registration returned by {@link registerGatewayLlmAdapter}. */
export interface GatewayLlmRegistration {
  readonly adapter: GatewayLlmAdapter
  readonly handle: ProviderRegistrationHandleLike
  /** Swap provider routes when the registry has committed a new generation. */
  readonly sync: () => boolean
}

/** A route registration handle, structurally matching `dsh-llm`'s. */
export interface ProviderRegistrationHandleLike {
  /** Release every route this registration holds. */
  (): void
  /** Replace the registration's routes atomically. */
  replace(providers: string[]): void
}

/** The descriptor list behind either a registry or a fixed array. */
function descriptorsOf(models: ModelRegistry | readonly ModelDescriptor[]): readonly ModelDescriptor[] {
  return Array.isArray(models) ? models : (models as ModelRegistry).all
}

/** Flatten a harness message's blocks into canonical text and tool calls. */
function projectMessage(message: RequestMessage): ChatMessage {
  let text = ''
  const toolCalls: Array<{ id: string; name: string; arguments: string }> = []
  for (const block of message.content as readonly ContentBlock[]) {
    switch (block.type) {
      case 'text':
        text += block.text
        break
      case 'reasoning':
        text += block.text
        break
      case 'tool-call':
        toolCalls.push({ id: block.id, name: block.name, arguments: block.arguments })
        break
      case 'image':
        text += '[image]'
        break
      case 'file':
        text += '[file]'
        break
      default:
        // tool-addition / tool-removal and any plugin-declared block are not
        // model-facing text on the gateway's wire.
        break
    }
  }
  return {
    role: message.role,
    content: text,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(message.role === 'tool' ? { toolCallId: message.toolCallId } : {}),
  }
}

/** Map canonical usage to the harness's disjoint-count convention. */
export function toHarnessUsage(usage: TokenUsage): HarnessUsage {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  return {
    // The harness's `inputTokens` is uncached input only; ours includes the
    // cached prefix, so subtract it rather than double-counting.
    inputTokens: Math.max(0, usage.inputTokens - cacheRead - cacheWrite),
    outputTokens: usage.outputTokens,
    ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

/** Map a canonical terminal to a harness finish reason. */
function toHarnessFinish(chunk: Extract<StreamChunk, { type: 'finish' }>): FinishReason {
  if (chunk.reason === 'stop') return { kind: 'stop' }
  if (chunk.reason === 'length') return { kind: 'max-tokens' }
  if (chunk.reason === 'tool-calls') return { kind: 'tool-calls' }
  const failure: LlmFailure = {
    message: chunk.error?.message ?? 'the request ended abnormally',
    code: chunk.error?.code ?? 'UPSTREAM',
  }
  return chunk.reason === 'cancelled'
    ? { kind: 'aborted', failure }
    : { kind: 'error', failure }
}

/**
 * The gateway's `LlmAdapter`.
 */
export class GatewayLlmAdapter extends LlmAdapter {
  private readonly dispatch: GatewayDispatch
  private readonly models: () => readonly ModelDescriptor[]
  private readonly mintRequestId: () => string

  constructor(options: GatewayLlmAdapterOptions) {
    super()
    this.dispatch = options.dispatch
    this.models = Array.isArray(options.models)
      ? () => options.models as readonly ModelDescriptor[]
      : () => descriptorsOf(options.models)
    this.mintRequestId = options.requestId ?? (() => `req_${randomUUID()}`)
  }

  /** Describe one provider route. */
  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: 'aifudogs gateway' }
  }

  /** Advertise the registry's chat-capable models. */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.models()
      .filter(model => model.capabilities.includes('chat'))
      .map(model => ({
        provider,
        id: model.id,
        name: model.id,
        ...(model.capabilities.includes('vision') ? { inputModalities: ['text', 'image'] as const } : {}),
      }))
  }

  /** Resolve one model's metadata. */
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  /** Stream one call through the gateway. */
  override async * stream(options: GenerateOptions): AsyncIterable<HarnessChunk> {
    const request: GatewayRequest = {
      requestId: this.mintRequestId(),
      model: options.model,
      messages: options.messages.map(projectMessage),
      stream: true,
      metadata: new Map(),
    }

    // Fixed block slots: text is 0, reasoning is 1, and tool calls follow.
    // Keeping them distinct means a consumer never sees chain-of-thought
    // rendered as visible answer text.
    let textOpen = false
    let text = ''
    let reasoningOpen = false
    let reasoning = ''
    let toolIndex = 2
    const openTools = new Map<number, { index: number; id: ToolCallId; name: string; arguments: string }>()
    let pending: HarnessChunk | undefined

    const closeBlocks = (): HarnessChunk[] => {
      const closing: HarnessChunk[] = []
      if (textOpen) {
        closing.push({ type: 'block-end', index: 0, block: { type: 'text', text } })
        textOpen = false
      }
      if (reasoningOpen) {
        closing.push({ type: 'block-end', index: 1, block: { type: 'reasoning', text: reasoning } })
        reasoningOpen = false
      }
      for (const tool of openTools.values()) {
        closing.push({
          type: 'block-end',
          index: tool.index,
          block: { type: 'tool-call', id: tool.id as ToolCallId, name: tool.name, arguments: tool.arguments },
        })
      }
      openTools.clear()
      return closing
    }

    try {
      for await (const chunk of this.dispatch(request, { requestId: request.requestId }, options.signal)) {
        switch (chunk.type) {
          case 'text-delta':
            if (!textOpen) {
              textOpen = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            text += chunk.text
            yield { type: 'text-delta', index: 0, text: chunk.text }
            break
          case 'reasoning-delta':
            if (!reasoningOpen) {
              reasoningOpen = true
              yield { type: 'block-start', index: 1, blockType: 'reasoning' }
            }
            reasoning += chunk.text
            yield { type: 'reasoning-delta', index: 1, text: chunk.text }
            break
          case 'tool-call-delta': {
            let tool = openTools.get(chunk.index)
            if (tool === undefined) {
              tool = { index: toolIndex++, id: chunk.id as ToolCallId, name: chunk.name ?? '', arguments: '' }
              openTools.set(chunk.index, tool)
              yield { type: 'block-start', index: tool.index, blockType: 'tool-call' }
            }
            if (chunk.name !== undefined && chunk.name.length > 0) tool.name = chunk.name
            if (chunk.id.length > 0) tool.id = chunk.id as ToolCallId
            tool.arguments += chunk.argumentsDelta
            yield {
              type: 'tool-call-delta',
              index: tool.index,
              id: tool.id,
              ...(tool.name.length > 0 ? { name: tool.name } : {}),
              argumentsDelta: chunk.argumentsDelta,
            }
            break
          }
          case 'usage':
            yield { type: 'usage', usage: toHarnessUsage(chunk.usage) }
            break
          case 'finish':
            // dsh-llm requires usage before the terminal finish; providers may
            // send usage *after* it, so the terminal is held until the stream
            // settles.
            pending = { type: 'finish', reason: toHarnessFinish(chunk) }
            break
        }
      }
    } catch (error) {
      if (options.signal?.aborted === true) {
        for (const block of closeBlocks()) yield block
        yield {
          type: 'finish',
          reason: { kind: 'aborted', failure: { message: 'the request was aborted', code: 'ABORTED' } },
        }
        return
      }
      for (const block of closeBlocks()) yield block
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: error instanceof Error ? error.message : String(error), code: 'UPSTREAM' },
        },
      }
      return
    }

    for (const block of closeBlocks()) yield block
    yield pending ?? { type: 'finish', reason: { kind: 'stop' } }
  }
}

/**
 * Register the gateway in a live dsh-llm runtime.
 *
 * The registry is mutable by whole-generation replacement. Keeping the model
 * source live makes discovery reflect the committed generation, while `sync`
 * uses dsh-llm's validate-then-commit handle to update the provider routes
 * atomically. The caller should invoke `sync` at its composition boundary
 * before handing a stream to the runtime.
 */
export function registerGatewayLlmAdapter(
  runtime: Pick<LlmRuntime, 'registerAdapter'>,
  options: GatewayLlmAdapterOptions & { readonly registry: ModelRegistry },
): GatewayLlmRegistration {
  const adapter = new GatewayLlmAdapter(options)
  const routes = (): string[] => options.registry.allProviders.map(provider => provider.id)
  let generation = options.registry.generation
  const handle = runtime.registerAdapter(routes(), adapter)
  return {
    adapter,
    handle,
    sync: () => {
      const next = options.registry.generation
      if (next === generation) return false
      swapProviderRoutes(handle, routes())
      generation = next
      return true
    },
  }
}

/**
 * Swap a registration's provider routes atomically.
 *
 * The route set is validated in full **before** the runtime is asked to
 * commit: an empty name, a duplicate, or an invalid entry throws and leaves
 * the current routes serving. The runtime's `replace()` repeats the check as
 * the authoritative one, so this wrapper is a fail-fast front door, not a
 * second implementation of the rule.
 * @param handle - the registration handle from `registerAdapter()`.
 * @param providers - the complete next route set.
 * @throws {Error} when the candidate set is invalid.
 */
export function swapProviderRoutes(handle: ProviderRegistrationHandleLike, providers: readonly string[]): void {
  const seen = new Set<string>()
  for (const provider of providers) {
    if (provider.length === 0) throw new Error('a provider route name must be non-empty')
    if (seen.has(provider)) throw new Error(`the provider route "${provider}" is duplicated`)
    seen.add(provider)
  }
  handle.replace([...providers])
}
