// SPDX-License-Identifier: Apache-2.0
/**
 * Live checks for the llmsim adapter.
 *
 * The whole suite is skipped when the native package cannot be resolved, so a
 * checkout without the optional devDependency stays green. The one check
 * outside the suite still proves that `available()` itself never throws.
 */

import { afterAll, describe, expect, it } from 'vitest'
import { llmsimUpstream } from '../lib/llmsim-upstream.ts'
import type { UpstreamHandle } from '../lib/types.ts'

/** Shared by the live checks and closed once at the end. */
let handle: UpstreamHandle | undefined

afterAll(async () => {
  await handle?.close()
})

it('available() is a side-effect-free check', () => {
  expect(llmsimUpstream.kind).toBe('llmsim')
  expect(() => llmsimUpstream.available()).not.toThrow()
})

describe.skipIf(!llmsimUpstream.available())('the llmsim adapter against a real server', () => {
  it(
    'starts, streams a marked completion, reports stats and closes idempotently',
    async () => {
      handle = await llmsimUpstream.start({
        latency: 'instant',
        targetTokens: 60,
        errorRates: { rateLimit: 0, serverError: 0, timeout: 0 },
      })

      expect(handle.openaiBaseUrl).toMatch(/\/openai\/v1$/)
      expect(handle.upstreamModel).toBe('gpt-5')
      expect(typeof handle.version).toBe('string')
      expect(handle.markerFor('chat-short')).toBe('[[llmsim:chat-short]]')
      expect(handle.markerFor('chat-short', { seed: 7, speed: 1 })).toBe(
        '[[llmsim:chat-short seed=7 speed=1]]',
      )

      const response = await fetch(`${handle.openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: handle.upstreamModel,
          stream: true,
          messages: [
            { role: 'user', content: `Say hello. ${handle.markerFor('chat-short', { seed: 7 })}` },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      })
      expect(response.ok).toBe(true)
      const body = await response.text()
      expect(body).toContain('data:')
      expect(body).toContain('[DONE]')

      // A second, non-streaming call proves the vendored scenario files are
      // actually selectable, not merely accepted at startup.
      const toolsResponse = await fetch(`${handle.openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: handle.upstreamModel,
          messages: [
            { role: 'user', content: `Run it. ${handle.markerFor('parallel-tools', { seed: 7 })}` },
          ],
          tools: ['read_file', 'bash', 'write_file', 'search'].map(name => ({
            type: 'function',
            function: {
              name,
              parameters: { type: 'object', properties: { path: { type: 'string' } } },
            },
          })),
        }),
        signal: AbortSignal.timeout(15_000),
      })
      expect(toolsResponse.ok).toBe(true)
      const toolBody = await toolsResponse.json()
      expect(toolBody.choices[0].message.tool_calls).toHaveLength(4)

      const stats = handle.stats()
      expect(stats.requests).toBeGreaterThanOrEqual(2)
      expect(stats.promptTokens).toBeGreaterThan(0)
      expect(stats.completionTokens).toBeGreaterThan(0)
      expect(stats.totalTokens).toBe(stats.promptTokens + stats.completionTokens)
      expect(stats.errors).toBeGreaterThanOrEqual(0)

      await handle.close()
      await handle.close()
    },
    25_000,
  )
})
