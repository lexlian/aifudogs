// SPDX-License-Identifier: Apache-2.0
import type { AsyncTokenCounter } from './types.ts'

const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const DEFAULT_TIMEOUT_MS = 2000

/**
 * Build the Anthropic `count_tokens` client. No network call is made here (or
 * at import); the fetch happens only when `count` is invoked. Transport,
 * non-2xx and malformed-body failures are thrown to the caller, which decides
 * whether to fail open — this module never swallows them.
 */
export function createAnthropicCountClient(options: {
  baseUrl?: string
  apiKey: string
  model: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
}): AsyncTokenCounter {
  const baseUrl = options.baseUrl ?? DEFAULT_BASE_URL
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fetchImpl = options.fetch ?? globalThis.fetch
  const { apiKey, model } = options

  return {
    source: 'provider',
    async count(text: string): Promise<number> {
      const response = await fetchImpl(`${baseUrl}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: text }] }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) {
        throw new Error(`Anthropic count_tokens returned HTTP ${response.status} ${response.statusText}`)
      }
      const payload: unknown = await response.json()
      if (typeof payload !== 'object' || payload === null) {
        throw new Error('Anthropic count_tokens returned a malformed body: expected an object')
      }
      const inputTokens = (payload as { input_tokens?: unknown }).input_tokens
      if (typeof inputTokens !== 'number' || !Number.isFinite(inputTokens)) {
        throw new Error('Anthropic count_tokens returned a malformed body: input_tokens is not a finite number')
      }
      return Number(inputTokens)
    },
  }
}
