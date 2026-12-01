// SPDX-License-Identifier: Apache-2.0
/**
 * Stable/variable prefix segmentation.
 *
 * The stable prefix is what repeats across requests: the system/developer
 * messages, the tool definitions, and every conversation turn before the
 * current user message. The variable suffix is the new turn. A cache
 * breakpoint belongs at the end of the stable region, because that is the
 * longest byte-identical prefix the provider can retain.
 *
 * Segmentation is deterministic: the same conversation history produces the
 * same stable text byte for byte, which is what makes a prefix hash a usable
 * cache-affinity key.
 *
 * Breakpoint placement itself lives in `anthropic.ts` / `openai.ts`, driven by
 * `plan.ts`: there is one segmentation and two wire spellings (D-C1).
 */

import type { ChatMessage } from '@aifudogs/gateway-core'
import { liveZoneIndexOf } from '@aifudogs/gateway-core'

/** The options segmentation accepts. */
export interface SegmentOptions {
  /** Tool schemas, as the provider will see them. */
  readonly tools?: unknown
  /** Extra stable text prepended by the caller (a system prompt held outside messages). */
  readonly system?: string
}

/** One conversation's prefix split. */
export interface PrefixSegmentation {
  /** The messages that repeat across requests. */
  readonly stableMessages: readonly ChatMessage[]
  /** The messages that are new this turn. */
  readonly variableMessages: readonly ChatMessage[]
  /** The stable text, canonicalized. */
  readonly stableText: string
  /** The variable text. */
  readonly variableText: string
}

/** Serialize a message deterministically. */
function messageText(message: ChatMessage): string {
  return [
    message.role,
    message.content,
    ...(message.toolCalls ?? []).map(call => `${call.id}:${call.name}:${call.arguments}`),
    ...(message.toolCallId !== undefined ? [`tool:${message.toolCallId}`] : []),
  ].join('\u0000')
}

/**
 * Split a conversation into its stable prefix and variable suffix.
 *
 * The rule: leading system/developer messages are stable, and every message
 * before the **last** user message is stable history. If there is no user
 * message, the whole conversation is stable — except that the compressor's
 * live zone (from `liveZoneIndexOf`: the last message, only when its role is
 * user/tool) is always variable, as is everything after it. Without that
 * guard a `tool`-last, user-less conversation would mark the very message the
 * compressor rewrites as stable, breaking the prefix hash and the provider's
 * cached bytes.
 * @param messages - the conversation.
 * @param options - tools and an external system prompt.
 * @returns the stable/variable split.
 */
export function segmentPrefix(messages: readonly ChatMessage[], options: SegmentOptions = {}): PrefixSegmentation {
  const live = liveZoneIndexOf(messages)
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === 'user') {
      lastUser = index
      break
    }
  }

  const stableMessages: ChatMessage[] = []
  const variableMessages: ChatMessage[] = []
  const stableParts: string[] = []
  if (options.system !== undefined) stableParts.push(options.system)
  if (options.tools !== undefined) stableParts.push(JSON.stringify(options.tools))

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!
    const isLeadingInstruction = index === 0 && (message.role === 'system' || message.role === 'developer')
    const isHistory = lastUser >= 0 ? index < lastUser : true
    if ((isLeadingInstruction || isHistory) && (live < 0 || index < live)) {
      stableMessages.push(message)
      stableParts.push(messageText(message))
    } else {
      variableMessages.push(message)
    }
  }

  const stableText = stableParts.join('\u0001')
  const variableText = variableMessages.map(messageText).join('\u0001')
  return {
    stableMessages,
    variableMessages,
    stableText,
    variableText,
  }
}
