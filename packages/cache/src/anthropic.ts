// SPDX-License-Identifier: Apache-2.0
/**
 * The Anthropic `cache_control` adapter (D-C1, D-C4).
 *
 * Anthropic's prefix order is tools, then the system prompt, then messages, and
 * a `cache_control` marker on a block tells the provider to cache everything up
 * to it. The plan already knows the three boundaries; this module is the only
 * place that knows Anthropic's spelling of them.
 *
 * Two rules the transform must not break:
 *
 * 1. **A client's own marker wins.** If the caller already marked a block, the
 *    transform keeps its type and TTL and adds nothing; it merges, never
 *    replaces.
 * 2. **The passthrough stays lossless when unused.** This function clones its
 *    input, so a request the policy does not opt in is forwarded byte for byte
 *    by the caller, not re-serialized here.
 */

import type { ChatMessage } from '@aifudogs/gateway-core'
import { canonicalJson } from './canonical.ts'
import type { CacheTtl, PrefixInput, PrefixPlan } from './plan.ts'

/** One Anthropic content block. */
export interface AnthropicBlock {
  type?: string
  text?: string
  cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h'; [field: string]: unknown }
  [field: string]: unknown
}

/** An Anthropic-shaped request body. */
export interface AnthropicBody {
  system?: string | AnthropicBlock[]
  tools?: AnthropicBlock[]
  messages?: Array<{ role: string; content: string | AnthropicBlock[]; [field: string]: unknown }>
  [field: string]: unknown
}

/** What the transform did. */
export interface AnthropicBreakpointResult {
  /** The transformed clone; the input is untouched. */
  readonly body: AnthropicBody
  /** How many markers were placed or kept. */
  readonly breakpoints: number
  /** Why no marker was placed, when none was. */
  readonly skipped?: 'below-minimum' | 'nothing-to-mark' | 'unsupported-style'
}

/** The text a content value contributes to the prefix. */
function contentText(content: string | AnthropicBlock[]): string {
  if (typeof content === 'string') return content
  return content
    .map(block => (typeof block.text === 'string' ? block.text : canonicalJson(block)))
    .join('\u0000')
}

/**
 * Read an Anthropic body as the plan's input shape.
 *
 * The system prompt is a top-level field here rather than a message, which is
 * why the plan takes it separately: the message indices it returns then line up
 * with `body.messages` exactly, with no translation in the adapter.
 * @param body - the raw Anthropic body.
 * @returns the system prompt, tools and conversation.
 */
export function anthropicPrefixInput(body: AnthropicBody): PrefixInput {
  const system = typeof body.system === 'string'
    ? body.system
    : Array.isArray(body.system)
      ? body.system.map(block => (typeof block.text === 'string' ? block.text : '')).filter(text => text.length > 0).join('\n')
      : undefined
  const messages: ChatMessage[] = (body.messages ?? []).map(message => ({
    role: message.role === 'assistant' ? 'assistant' as const : 'user' as const,
    content: contentText(message.content),
  }))
  return {
    ...(system !== undefined && system.length > 0 ? { system } : {}),
    ...(body.tools !== undefined ? { tools: body.tools } : {}),
    messages,
  }
}

/** Merge the plan's TTL into an existing marker without overwriting the client's. */
function mark(block: AnthropicBlock, ttl: CacheTtl): AnthropicBlock {
  const existing = block.cache_control
  if (existing !== undefined && existing.type === 'ephemeral') {
    return { ...block, cache_control: { ...existing, ...(existing.ttl === undefined ? { ttl } : {}) } }
  }
  return { ...block, cache_control: { type: 'ephemeral', ttl } }
}

/**
 * Place `cache_control` markers at the plan's positions.
 * @param input - the raw Anthropic body.
 * @param plan - the plan computed from {@link anthropicPrefixInput}.
 * @param options - the marker TTL and budget.
 * @returns the transformed clone and what it did.
 */
export function applyAnthropicBreakpoints(
  input: AnthropicBody,
  plan: PrefixPlan,
  options: { readonly ttl?: CacheTtl; readonly maxBreakpoints?: number } = {},
): AnthropicBreakpointResult {
  const body: AnthropicBody = structuredClone(input)
  if (plan.style !== 'anthropic') return { body, breakpoints: 0, skipped: 'unsupported-style' }
  if (!plan.eligible) return { body, breakpoints: 0, skipped: 'below-minimum' }

  const ttl = options.ttl ?? '5m'
  const budget = Math.max(0, options.maxBreakpoints ?? 4)
  let breakpoints = 0

  const toolIndex = plan.targets.toolIndex
  if (toolIndex !== undefined && toolIndex >= 0 && (body.tools?.length ?? 0) > toolIndex && breakpoints < budget) {
    body.tools = body.tools!.map((tool, index) => (index === toolIndex ? mark(tool, ttl) : tool))
    breakpoints++
  }

  if (plan.targets.system && breakpoints < budget) {
    const blocks = typeof body.system === 'string'
      ? [{ type: 'text', text: body.system }]
      : Array.isArray(body.system) ? body.system : []
    if (blocks.length > 0) {
      const last = blocks.length - 1
      body.system = blocks.map((block, index) => (index === last ? mark(block, ttl) : block))
      breakpoints++
    }
  }

  const messageIndex = plan.targets.lastStableMessageIndex
  const messages = body.messages
  if (messageIndex !== undefined && messages !== undefined && messageIndex >= 0 && messageIndex < messages.length && breakpoints < budget) {
    const target = messages[messageIndex]!
    // A string content becomes a one-block array: Anthropic accepts both, and
    // a marker needs a block to sit on.
    const blocks: AnthropicBlock[] = typeof target.content === 'string'
      ? [{ type: 'text', text: target.content }]
      : target.content
    if (blocks.length > 0) {
      const last = blocks.length - 1
      messages[messageIndex] = {
        ...target,
        content: blocks.map((block, index) => (index === last ? mark(block, ttl) : block)),
      }
      breakpoints++
    }
  }

  return breakpoints === 0
    ? { body, breakpoints, skipped: 'nothing-to-mark' }
    : { body, breakpoints }
}
