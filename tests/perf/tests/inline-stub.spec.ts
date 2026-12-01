// SPDX-License-Identifier: Apache-2.0
/**
 * Functional tests for the zero-dependency inline mock upstream.
 *
 * Every test starts a real in-process HTTP server on an ephemeral port and
 * drives it with real `fetch` calls — no mocks, no native binding, no network
 * beyond loopback. This is the ungated CI tier of the perf upstream seam.
 */

import { afterEach, describe, expect, it } from 'vitest'
import { estimateTokens, inlineStubUpstream } from '../lib/inline-stub.ts'
import type { UpstreamHandle, UpstreamStartOptions } from '../lib/types.ts'

/** Loose shape of a decoded chat chunk / completion for assertions. */
interface Frame {
  id?: string
  object?: string
  created?: number
  model?: string
  choices?: Array<{
    delta?: {
      role?: string
      content?: string | null
      tool_calls?: Array<{
        index?: number
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    message?: {
      role?: string
      content?: string | null
      tool_calls?: Array<{
        id?: string
        type?: string
        function?: { name?: string; arguments?: string }
      }>
    }
    finish_reason?: string | null
  }>
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }
}

const handles: UpstreamHandle[] = []

async function startStub(options?: UpstreamStartOptions): Promise<UpstreamHandle> {
  const handle = await inlineStubUpstream.start(options)
  handles.push(handle)
  return handle
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()?.close()
  }
})

function post(handle: UpstreamHandle, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${handle.openaiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** Extract the payloads of `data:` lines from an SSE body. */
function sseData(text: string): string[] {
  return text.split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => line.slice('data: '.length))
}

/** Decode all `data:` lines except the `[DONE]` sentinel into frames. */
function sseFrames(text: string): Frame[] {
  return sseData(text)
    .filter(line => line !== '[DONE]')
    .map(line => JSON.parse(line) as Frame)
}

function isCompleteObject(text: string): boolean {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

describe('inlineStubUpstream', () => {
  it('reports its identity and availability', () => {
    expect(inlineStubUpstream.kind).toBe('inline')
    expect(inlineStubUpstream.available()).toBe(true)
  })

  it('markerFor embeds the scenario, seed and speed deterministically', async () => {
    const handle = await startStub()
    expect(handle.markerFor('chat')).toBe('[[inline:chat]]')
    expect(handle.markerFor('agent', { seed: 7, speed: 0.5 })).toBe('[[inline:agent seed=7 speed=0.5]]')
    expect(handle.markerFor('chat', { seed: 7 })).toBe(handle.markerFor('chat', { seed: 7 }))
  })

  it('serves /health and /openai/v1/models', async () => {
    const handle = await startStub()
    expect(handle.version).toBe('inline-0.1')
    expect(handle.upstreamModel).toBe('gpt-4o-mini')
    expect(handle.openaiBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/openai\/v1$/)

    const root = handle.openaiBaseUrl.replace(/\/openai\/v1$/, '')
    const health = await fetch(`${root}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ status: 'ok' })

    const models = await fetch(`${handle.openaiBaseUrl}/models`)
    expect(models.status).toBe(200)
    const body = await models.json() as { object: string; data: Array<{ id: string }> }
    expect(body.object).toBe('list')
    expect(body.data[0]?.id).toBe(handle.upstreamModel)
  })

  it('returns a complete non-stream JSON chat completion', async () => {
    const handle = await startStub()
    const prompt = 'hello there world'
    const response = await post(handle, {
      model: handle.upstreamModel,
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    })
    expect(response.status).toBe(200)
    const body = await response.json() as Frame
    expect(body.id).toBeTypeOf('string')
    expect(body.object).toBe('chat.completion')
    expect(body.created).toBeTypeOf('number')
    expect(body.model).toBe(handle.upstreamModel)
    expect(body.choices).toHaveLength(1)

    const choice = body.choices?.[0]
    expect(choice?.message?.role).toBe('assistant')
    expect(choice?.message?.content?.length).toBeGreaterThan(0)
    expect(choice?.finish_reason).toBe('stop')
    expect(body.usage?.prompt_tokens).toBe(estimateTokens(prompt))
    expect(body.usage?.completion_tokens).toBeGreaterThan(0)
    expect(body.usage?.total_tokens).toBe(
      (body.usage?.prompt_tokens ?? 0) + (body.usage?.completion_tokens ?? 0),
    )
  })

  it('emits valid SSE frames ending in [DONE] when streaming', async () => {
    const handle = await startStub()
    const prompt = 'stream me a reply please'
    const response = await post(handle, {
      model: handle.upstreamModel,
      messages: [{ role: 'user', content: prompt }],
      stream: true,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')

    const text = await response.text()
    const data = sseData(text)
    expect(data.length).toBeGreaterThanOrEqual(5)
    expect(data.at(-1)).toBe('[DONE]')

    const frames = sseFrames(text)
    expect(frames[0]?.choices?.[0]?.delta?.role).toBe('assistant')
    expect(frames.some(frame =>
      typeof frame.choices?.[0]?.delta?.content === 'string'
      && (frame.choices[0]?.delta?.content?.length ?? 0) > 0,
    )).toBe(true)

    const usage = frames.find(frame => frame.usage !== undefined)?.usage
    expect(usage?.prompt_tokens).toBe(estimateTokens(prompt))
    expect(usage?.total_tokens).toBe((usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0))
    expect(frames.some(frame => frame.choices?.[0]?.finish_reason === 'stop')).toBe(true)
  })

  it('emits a tool call in the non-stream shape', async () => {
    const handle = await startStub()
    const response = await post(handle, {
      messages: [{ role: 'user', content: 'find the docs' }],
      tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }],
      tool_choice: 'required',
      stream: false,
    })
    expect(response.status).toBe(200)
    const body = await response.json() as Frame
    const choice = body.choices?.[0]
    expect(choice?.finish_reason).toBe('tool_calls')
    expect(choice?.message?.content).toBe('')

    const call = choice?.message?.tool_calls?.[0]
    expect(call?.id).toBeTypeOf('string')
    expect(call?.type).toBe('function')
    expect(call?.function?.name).toBe('search')
    expect(JSON.parse(call?.function?.arguments ?? '{}')).toEqual({ q: 'inline' })
  })

  it('emits streamed tool-call deltas with finish_reason tool_calls', async () => {
    const handle = await startStub()
    const response = await post(handle, {
      messages: [{ role: 'user', content: 'look it up' }],
      tools: [{ type: 'function', function: { name: 'lookup', parameters: {} } }],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      stream: true,
    })
    const text = await response.text()
    const data = sseData(text)
    expect(data.at(-1)).toBe('[DONE]')

    const frames = sseFrames(text)
    const toolFrames = frames.filter(frame => frame.choices?.[0]?.delta?.tool_calls?.length)
    expect(toolFrames.length).toBeGreaterThanOrEqual(2)
    expect(toolFrames[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.function?.name).toBe('lookup')
    expect(toolFrames[0]?.choices?.[0]?.delta?.tool_calls?.[0]?.id).toBeTypeOf('string')
    expect(frames.some(frame => frame.choices?.[0]?.finish_reason === 'tool_calls')).toBe(true)
  })

  it('emits deliberately broken SSE in malformed mode', async () => {
    const handle = await startStub({ malformed: true })
    const response = await post(handle, {
      messages: [{ role: 'user', content: 'break the stream' }],
      stream: true,
    })
    const text = await response.text()
    const lines = text.split('\n')

    // A truncated JSON frame ...
    expect(lines.some(line =>
      line.startsWith('data: {') && !isCompleteObject(line.slice('data: '.length)),
    )).toBe(true)
    // ... a line with no `data:` prefix ...
    expect(lines.some(line =>
      line.length > 0 && !line.startsWith('data:') && !line.startsWith('event:'),
    )).toBe(true)
    // ... and no terminal sentinel (early raw close).
    expect(text).not.toContain('[DONE]')
    expect(handle.stats().errors).toBeGreaterThanOrEqual(1)
  })

  it('accumulates deterministic stats counters', async () => {
    const handle = await startStub()
    expect(handle.stats()).toEqual({
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      errors: 0,
    })

    const prompt = 'one two three four five'
    const response = await post(handle, {
      messages: [{ role: 'user', content: prompt }],
      stream: false,
    })
    await response.json()

    const stats = handle.stats()
    expect(stats.requests).toBe(1)
    expect(stats.promptTokens).toBe(estimateTokens(prompt))
    expect(stats.completionTokens).toBeGreaterThan(0)
    expect(stats.totalTokens).toBe(stats.promptTokens + stats.completionTokens)
    expect(stats.errors).toBe(0)
  })

  it('close() is idempotent', async () => {
    const handle = await inlineStubUpstream.start()
    await handle.close()
    await expect(handle.close()).resolves.toBeUndefined()
    await expect(handle.close()).resolves.toBeUndefined()
  })
})

interface BudgetEnvelope {
  type?: string
  error: {
    code?: string
    message?: string
    type?: string
    details?: Record<string, string | number>
  }
}

describe('inlineStubUpstream budget signals', () => {
  /** fetch joins repeated header lines with a comma; split them back apart. */
  function warningEntries(response: Response): string[] {
    const header = response.headers.get('x-gateway-budget-warning')
    return header === null ? [] : header.split(/,\s*/).filter(entry => entry.length > 0)
  }

  function chat(handle: UpstreamHandle, stream = false): Promise<Response> {
    return post(handle, {
      messages: [{ role: 'user', content: 'budget signal please' }],
      stream,
    })
  }

  it('emits no budget signals by default', async () => {
    const handle = await startStub()
    const response = await chat(handle)
    expect(response.status).toBe(200)
    expect(warningEntries(response)).toEqual([])
    const body = await response.json() as Record<string, unknown>
    expect(body['type']).toBeUndefined()
    expect(body['error']).toBeUndefined()
    expect(handle.stats().errors).toBe(0)
  })

  it('emits multiple budget warning entries in the gateway wire format', async () => {
    const day = new Date().toISOString().slice(0, 10)
    const handle = await startStub({ budgetSignals: { warnings: 3 } })
    const response = await chat(handle)
    expect(response.status).toBe(200)
    const entries = warningEntries(response)
    expect(entries).toHaveLength(3)
    entries.forEach((entry, index) => {
      expect(entry).toBe(`scope=budget-tag/bt-${index + 1}; remaining=${900 - index}; window=${day}`)
    })
  })

  it('attaches the warning header to a streamed response as well', async () => {
    const handle = await startStub({ budgetSignals: { warnings: 1 } })
    const response = await chat(handle, true)
    expect(response.status).toBe(200)
    expect(warningEntries(response)).toHaveLength(1)
    expect(await response.text()).toContain('[DONE]')
  })

  it('emits a structured 402 budget_exceeded refusal', async () => {
    const day = new Date().toISOString().slice(0, 10)
    const handle = await startStub({ budgetSignals: { refusal: 'budget_exceeded' } })
    const response = await chat(handle)
    expect(response.status).toBe(402)
    const body = await response.json() as BudgetEnvelope
    expect(body.type).toBe('error')
    expect(body.error.code).toBe('budget_exceeded')
    expect(body.error.message).toContain('bt-1')
    expect(body.error.details).toEqual({
      targetKind: 'budget_tag',
      targetId: 'bt-1',
      window: 'daily',
      windowStart: day,
      scope: 'budget-tag/bt-1',
      limit: 1_000,
      used: 1_000,
      requested: 1,
    })
    // A gateway refusal is not an upstream failure.
    expect(handle.stats().errors).toBe(0)
  })

  it('emits a structured 429 rate_limited refusal with an RPM scope', async () => {
    const handle = await startStub({ budgetSignals: { refusal: 'rate_limited' } })
    const response = await chat(handle)
    expect(response.status).toBe(429)
    const body = await response.json() as BudgetEnvelope
    expect(body.type).toBe('error')
    expect(body.error.code).toBe('rate_limited')
    expect(body.error.message).toContain('RPM budget-tag/bt-1')
    expect(body.error.details).toMatchObject({
      scope: 'RPM budget-tag/bt-1',
      targetKind: 'budget_tag',
      targetId: 'bt-1',
      window: 'minute',
    })
    for (const field of ['limit', 'used', 'requested'] as const) {
      expect(typeof body.error.details?.[field]).toBe('number')
    }
  })

  it('defers budget signals until afterCalls calls', async () => {
    const handle = await startStub({
      budgetSignals: { refusal: 'budget_exceeded', afterCalls: 2 },
    })
    for (let index = 0; index < 2; index++) {
      const warm = await chat(handle)
      expect(warm.status).toBe(200)
      expect(warningEntries(warm)).toEqual([])
      await warm.json()
    }
    const refused = await chat(handle)
    expect(refused.status).toBe(402)
    const body = await refused.json() as BudgetEnvelope
    expect(body.error.code).toBe('budget_exceeded')
  })

  it('keeps warning headers on a refusal response', async () => {
    const handle = await startStub({
      budgetSignals: { warnings: 2, refusal: 'budget_exceeded' },
    })
    const response = await chat(handle)
    expect(response.status).toBe(402)
    expect(warningEntries(response)).toHaveLength(2)
    const body = await response.json() as BudgetEnvelope
    expect(body.error.code).toBe('budget_exceeded')
  })

  it('honors the errorRates upstream error mix', async () => {
    const cases = [
      [{ rateLimit: 1 }, 429, 'rate_limit_error'],
      [{ serverError: 1 }, 500, 'server_error'],
      [{ timeout: 1 }, 504, 'timeout_error'],
    ] as const
    for (const [errorRates, status, type] of cases) {
      const handle = await startStub({ errorRates })
      const response = await chat(handle)
      expect(response.status).toBe(status)
      // An injected upstream error is not a budget refusal envelope.
      expect(response.headers.get('x-gateway-budget-warning')).toBeNull()
      const body = await response.json() as BudgetEnvelope
      expect(body.error.type).toBe(type)
      expect(body.error.code).toBeUndefined()
      expect(handle.stats().errors).toBe(1)
    }
  })

  it('applies the error mix before budget signals start and the refusal after', async () => {
    const handle = await startStub({
      errorRates: { rateLimit: 1 },
      budgetSignals: { refusal: 'budget_exceeded', afterCalls: 1 },
    })
    const first = await chat(handle)
    expect(first.status).toBe(429)
    const firstBody = await first.json() as BudgetEnvelope
    expect(firstBody.error.type).toBe('rate_limit_error')

    const second = await chat(handle)
    expect(second.status).toBe(402)
    const secondBody = await second.json() as BudgetEnvelope
    expect(secondBody.error.code).toBe('budget_exceeded')
  })
})
