// SPDX-License-Identifier: Apache-2.0
/**
 * Data-plane traffic for the console E2E suite.
 *
 * One driver for blocking and streaming chat completions. Streaming is parsed
 * as SSE line by line (never regex-split as a whole body), and usage comes
 * from the provider's block or the final chunk — never from a local count.
 */

import type { Stack } from './stack.ts'

/** Observable reply facts. */
export interface TrafficResult {
  readonly status: number
  readonly body: any
  readonly usage?: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly totalTokens: number
    /** Cache classes the provider reported; zero when none were sent. */
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
  }
}

/** The usage shape an OpenAI-compatible reply carries. */
interface UsageWire {
  readonly prompt_tokens?: number
  readonly completion_tokens?: number
  readonly total_tokens?: number
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cached_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
  readonly cache_write_tokens?: number
  readonly prompt_tokens_details?: { readonly cached_tokens?: number }
  readonly input_tokens_details?: { readonly cached_tokens?: number }
}

/** Map either token vocabulary onto the harness's field names. */
function usageOf(value: unknown): TrafficResult['usage'] {
  const usage = value as UsageWire | undefined
  if (usage === undefined) return undefined
  const input = usage.prompt_tokens ?? usage.input_tokens
  const output = usage.completion_tokens ?? usage.output_tokens
  const total = usage.total_tokens ?? (input !== undefined && output !== undefined ? input + output : undefined)
  if (input === undefined || output === undefined || total === undefined) return undefined
  const cacheRead = usage.cached_tokens ?? usage.cache_read_input_tokens
    ?? usage.prompt_tokens_details?.cached_tokens ?? usage.input_tokens_details?.cached_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? 0
  return {
    inputTokens: input,
    outputTokens: output,
    totalTokens: total,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
  }
}

/** Parse an SSE body into content and the last usage block that appeared. */
function parseSse(raw: string): { content: string; usage?: TrafficResult['usage']; error?: unknown } {
  let content = ''
  let usage: TrafficResult['usage'] | undefined
  let error: unknown
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (payload.length === 0 || payload === '[DONE]') continue
    let chunk: {
      readonly choices?: readonly { readonly delta?: { readonly content?: string }; readonly message?: { readonly content?: string } }[]
      readonly usage?: unknown
      readonly error?: unknown
    }
    try {
      chunk = JSON.parse(payload) as typeof chunk
    } catch {
      continue
    }
    if (chunk.error !== undefined) error = chunk.error
    const choice = chunk.choices?.[0]
    const delta = choice?.delta?.content ?? choice?.message?.content
    if (typeof delta === 'string') content += delta
    const named = usageOf(chunk.usage)
    if (named !== undefined) usage = named
  }
  return { content, ...(usage === undefined ? {} : { usage }), ...(error === undefined ? {} : { error }) }
}

/**
 * Send one chat completion to the gateway.
 * @param stack - the running stack (its data-plane origin).
 * @param key - a virtual key plaintext.
 * @param opts - model, prompt, streaming flag and token cap.
 */
export async function sendChat(
  stack: Stack,
  key: string,
  opts: { model: string; prompt: string; stream?: boolean; maxTokens?: number },
): Promise<TrafficResult> {
  const stream = opts.stream === true
  const response = await fetch(`${stack.gateway}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(stream ? { accept: 'text/event-stream' } : {}),
    },
    body: JSON.stringify({
      model: opts.model,
      messages: [{ role: 'user', content: opts.prompt }],
      ...(opts.maxTokens === undefined ? {} : { max_tokens: opts.maxTokens }),
      ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
    }),
  })
  if (stream) {
    const raw = await response.text()
    const parsed = parseSse(raw)
    return {
      status: response.status,
      body: {
        ...(parsed.error === undefined ? {} : { error: parsed.error }),
        choices: [{ message: { role: 'assistant', content: parsed.content } }],
      },
      ...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
    }
  }
  const body = await response.json().catch(() => undefined)
  const usage = usageOf((body as { usage?: unknown } | undefined)?.usage)
  return {
    status: response.status,
    body,
    ...(usage === undefined ? {} : { usage }),
  }
}

/** A per-1M rate card, the unit micros-per-token that `priceTokens` uses. */
export interface RateCardPer1M {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/**
 * The exact micros a provider usage block bills at a per-1M rate card.
 * Mirrors `priceTokens` (`Math.round(tokens * ratePer1M)`) class by class;
 * cache classes are zero when the provider reported none (AP3).
 */
export function expectedMicros(
  usage: NonNullable<TrafficResult['usage']>, rates: RateCardPer1M,
): number {
  const cacheRead = usage.cacheReadTokens ?? 0
  const cacheWrite = usage.cacheWriteTokens ?? 0
  const billableInput = Math.max(0, usage.inputTokens - cacheRead - cacheWrite)
  return Math.round(billableInput * rates.input)
    + Math.round(usage.outputTokens * rates.output)
    + Math.round(cacheRead * rates.cacheRead)
    + Math.round(cacheWrite * rates.cacheWrite)
}
