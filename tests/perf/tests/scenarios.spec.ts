// SPDX-License-Identifier: Apache-2.0
/**
 * Ungated tests for the perf traffic planner and report renderer. Everything
 * here is pure computation — no network calls, no gateway, no upstream.
 *
 * The cache-regime tests (D-PERF-1) are the load-bearing ones: they pin the
 * property that makes a load run meaningful — the traffic's cache state is
 * *declared* and the plan actually produces it.
 */

import { describe, expect, it } from 'vitest'

import {
  buildPlan,
  expectedCacheHits,
  expectedDistinctPrefixes,
  jsonSchema,
  listScenarios,
  makeNonce,
  NONCE_PATTERN,
  type PlannedCall,
  type ScenarioId,
} from '../lib/scenarios.ts'
import {
  renderEnvelope,
  renderMarkdown,
  summariseSamples,
  type CallOutcome,
  type RunResult,
} from '../lib/report.ts'
import type { CorpusRow } from '../lib/corpus.ts'

function messagesOf(call: PlannedCall): Array<Record<string, unknown>> {
  const body = call.body as { messages?: Array<Record<string, unknown>> }
  return body.messages ?? []
}

function firstContent(call: PlannedCall): string {
  const message = messagesOf(call)[0]
  return typeof message?.content === 'string' ? message.content : ''
}

function lastUserContent(call: PlannedCall): string {
  const messages = messagesOf(call)
  const user = [...messages].reverse().find(message => message.role === 'user')
  return typeof user?.content === 'string' ? user.content : ''
}

/** A small deterministic corpus: distinct bodies of distinct lengths. */
const CORPUS: CorpusRow[] = Array.from({ length: 12 }, (_, index) => ({
  act: `Act ${index}`,
  prompt: `body ${index} ${'x'.repeat(index * 40)}`,
  forDevs: index % 3 === 0,
  type: 'TEXT',
  contributor: 'test',
}))

describe('listScenarios', () => {
  it('lists all six scenario ids in a stable order', () => {
    expect(listScenarios().map(item => item.id)).toEqual<ScenarioId[]>([
      'chat', 'duplicate', 'agent', 'spend', 'budget', 'mixed',
    ])
    expect(listScenarios().every(item => item.description.length > 0)).toBe(true)
  })
})

describe('buildPlan determinism', () => {
  it('produces identical plans for identical arguments and seed', () => {
    const args = { seed: 42, count: 9, streamRatio: 0.5, maxTokens: 64, model: 'gpt-4o-mini' }
    const first = buildPlan('chat', args)
    const second = buildPlan('chat', args)
    expect(second).toEqual(first)
    expect(first.calls).toHaveLength(9)
    expect(first.seed).toBe(42)
  })

  it('produces different plans for different seeds', () => {
    const a = buildPlan('chat', { seed: 1, count: 6, streamRatio: 0.5 })
    const b = buildPlan('chat', { seed: 2, count: 6, streamRatio: 0.5 })
    expect(a.calls).not.toEqual(b.calls)
  })

  it('uses the OpenAI chat-completions wire shape only for data-plane calls', () => {
    const plan = buildPlan('chat', { seed: 3, count: 4 })
    for (const call of plan.calls) {
      expect(call.method).toBe('POST')
      expect(call.path).toBe('/v1/chat/completions')
      expect(call.headers['content-type']).toBe('application/json')
      expect(call.body).toHaveProperty('messages')
      expect(call.tags.scenario).toBe('chat')
      expect(call.tags.session).toMatch(/^chat-/)
    }
  })
})

describe('the nonce (D-PERF-2)', () => {
  it('has a fixed shape', () => {
    for (let index = 0; index < 50; index += 1) {
      expect(makeNonce(() => index / 100)).toMatch(NONCE_PATTERN)
    }
  })

  it('is unique per draw', () => {
    // An advancing generator: `makeNonce` draws twelve hex characters, so a
    // constant generator would produce the same nonce every time.
    let state = 12345
    const rng = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648
      return state / 2147483648
    }
    const seen = new Set<string>()
    for (let index = 0; index < 200; index += 1) seen.add(makeNonce(rng))
    expect(seen.size).toBe(200)
  })

  it('cannot look like the PII the shipped guardrail pack matches', async () => {
    // The shipped rule pack is the authority here: a nonce that trips a
    // detector turns a load run into a content-safety run.
    const { DEFAULT_RULE_PACK } = await import('../../../packages/guardrail/src/rules/pack.ts')
    for (let index = 0; index < 500; index += 1) {
      const nonce = makeNonce(() => (index * 0.7919) % 1)
      for (const rule of DEFAULT_RULE_PACK) {
        const regex = new RegExp(rule.pattern, rule.flags ?? 'g')
        expect(regex.test(nonce), `${nonce} matched ${rule.id}`).toBe(false)
      }
    }
  })
})

describe('the cache regime (D-PERF-1)', () => {
  it('declares its regime and prefix shape on the plan', () => {
    const plan = buildPlan('chat', { seed: 1, count: 4, cacheRegime: 'warm', prefixShape: 'shared' })
    expect(plan.cacheRegime).toBe('warm')
    expect(plan.prefixShape).toBe('shared')
  })

  it('defaults to the cold regime with no stable prefix', () => {
    const plan = buildPlan('chat', { seed: 1, count: 4 })
    expect(plan.cacheRegime).toBe('cold')
    expect(plan.prefixShape).toBe('none')
  })

  it('gives every request a distinct body in the cold regime', () => {
    // The defect this fixes: the default plan sent the same bytes N times,
    // so 49 of 50 requests were L1 hits and the run measured the cache.
    const plan = buildPlan('chat', { seed: 7, count: 50 })
    const bodies = new Set(plan.calls.map(call => JSON.stringify(messagesOf(call))))
    expect(bodies.size).toBe(50)
    expect(plan.expectedCacheHits).toBe(0)
  })

  it('places the cold nonce in the system message so both layers are busted', () => {
    const plan = buildPlan('chat', {
      seed: 3, count: 2, cacheRegime: 'cold', prefixShape: 'shared', corpus: CORPUS,
    })
    for (const call of plan.calls) {
      const system = messagesOf(call).find(message => message.role === 'system')
      expect(system).toBeDefined()
      expect(String(system!.content)).toMatch(/\[nonce p[0-9a-f]{12}q\]/)
      // The last user turn carries no nonce in the cold regime.
      expect(lastUserContent(call)).not.toContain('[nonce')
    }
  })

  it('places the warm nonce in the last user turn and keeps the prefix byte-stable', () => {
    const plan = buildPlan('chat', {
      seed: 3, count: 5, cacheRegime: 'warm', prefixShape: 'shared', corpus: CORPUS, turns: 3,
    })
    const systems = new Set(plan.calls.map(call =>
      String(messagesOf(call).find(message => message.role === 'system')?.content)))
    // One stable prefix across every call: that is what a warm prefix cache
    // means. A varying history would change the prefix identity per request
    // and silently turn the warm regime into a cold one.
    expect(systems.size).toBe(1)
    for (const call of plan.calls) {
      expect(lastUserContent(call)).toMatch(/\[nonce p[0-9a-f]{12}q\]/)
    }
    expect(plan.expectedDistinctPrefixes).toBe(1)
  })

  it('gives every request a distinct prefix in the cold regime', () => {
    const plan = buildPlan('chat', {
      seed: 3, count: 6, cacheRegime: 'cold', prefixShape: 'shared', corpus: CORPUS, turns: 3,
    })
    expect(plan.expectedDistinctPrefixes).toBe(6)
  })

  it('makes no prefix claim when the shape has no stable region', () => {
    const plan = buildPlan('chat', { seed: 3, count: 6, prefixShape: 'none' })
    expect(plan.expectedDistinctPrefixes).toBeUndefined()
  })

  it('repeats a declared fraction of requests in the mixed regime', () => {
    const plan = buildPlan('chat', {
      seed: 3, count: 50, cacheRegime: 'mixed', cacheRepeatRate: 0.2, corpus: CORPUS,
    })
    const repeated = plan.calls.filter(call => call.tags.repeated === 'true')
    expect(repeated.length).toBe(10)
    // The repeated requests are byte-identical, so they collide on the L1 key.
    expect(plan.expectedCacheHits).toBe(10)
  })

  it('never repeats a request in the cold regime', () => {
    const plan = buildPlan('chat', { seed: 3, count: 50, cacheRegime: 'cold', corpus: CORPUS })
    expect(plan.calls.filter(call => call.tags.repeated === 'true')).toHaveLength(0)
    expect(plan.expectedCacheHits).toBe(0)
  })
})

describe('expectedCacheHits', () => {
  it('counts the requests that repeat an earlier one byte-for-byte', () => {
    const plan = buildPlan('duplicate', { seed: 7, count: 20, duplicates: 10, corpus: CORPUS })
    const seen = new Set<string>()
    let hits = 0
    for (const call of plan.calls) {
      const key = JSON.stringify(call.body)
      if (seen.has(key)) hits += 1
      else seen.add(key)
    }
    expect(expectedCacheHits(plan.calls)).toBe(hits)
  })

  it('ignores the streaming flag, which is not in the L1 key', () => {
    const plan = buildPlan('chat', { seed: 7, count: 10, streamRatio: 1, corpus: CORPUS })
    const streamed = plan.calls.every(call => call.stream)
    expect(streamed).toBe(true)
    expect(expectedCacheHits(plan.calls)).toBe(0)
  })
})

describe('expectedDistinctPrefixes', () => {
  it('makes no claim for the none shape', () => {
    const plan = buildPlan('chat', { seed: 1, count: 3, prefixShape: 'none' })
    expect(expectedDistinctPrefixes(plan.calls, 'none')).toBeUndefined()
  })
})

describe('duplicate scenario', () => {
  it('emits X exact repeats from a shared prefix pool and unique calls beyond it', () => {
    const plan = buildPlan('duplicate', {
      seed: 7, count: 12, duplicates: 8, prefixTokens: 1024, corpus: CORPUS,
    })
    expect(plan.calls).toHaveLength(12)
    const bodies = plan.calls.map(call => JSON.stringify(messagesOf(call)))
    const repeated = bodies.slice(0, 8)
    const unique = bodies.slice(8)
    expect(new Set(repeated).size).toBeLessThan(8)
    expect(new Set(unique).size).toBe(4)
    expect(unique.every(item => !repeated.includes(item))).toBe(true)
  })

  it('issues byte-identical requests for the repeats, so they can hit the cache', () => {
    const plan = buildPlan('duplicate', {
      seed: 7, count: 12, duplicates: 8, prefixTokens: 1024, corpus: CORPUS,
    })
    const bodies = plan.calls.map(call => JSON.stringify(call.body))
    // The L1 key covers the whole canonical request, so a repeat collides only
    // when the body, the nonce and the model all travel together. The pool
    // cycles, so a repeat lands on the same slot rather than on the next call.
    expect(bodies[0]).toBe(bodies[4]!)
    expect(bodies[1]).toBe(bodies[5]!)
    expect(bodies[0]).not.toBe(bodies[1]!)
    expect(plan.expectedCacheHits).toBeGreaterThan(0)
  })

  it('defaults the shared prefix to at least the llmsim cache-oracle boundary', () => {
    const plan = buildPlan('duplicate', { seed: 1, count: 2, duplicates: 2 })
    expect(firstContent(plan.calls[0]!).length).toBeGreaterThanOrEqual(1024 * 4)
  })
})

describe('the prompt corpus (D-PERF-2)', () => {
  it('draws the prompt bodies from the corpus', () => {
    const plan = buildPlan('chat', { seed: 1, count: 6, corpus: CORPUS, corpusSize: 4 })
    const bodies = plan.calls.map(call => lastUserContent(call))
    expect(bodies.every(body => body.includes('body '))).toBe(true)
  })

  it('selects the requested number of corpus entries', () => {
    const plan = buildPlan('chat', { seed: 1, count: 6, corpus: CORPUS, corpusSize: 4 })
    expect(plan.corpus).toHaveLength(4)
  })

  it('is deterministic for a seed', () => {
    const first = buildPlan('chat', { seed: 5, count: 6, corpus: CORPUS })
    const second = buildPlan('chat', { seed: 5, count: 6, corpus: CORPUS })
    expect(JSON.stringify(first.calls)).toBe(JSON.stringify(second.calls))
  })

  it('varies the bodies across calls rather than repeating one', () => {
    const plan = buildPlan('chat', { seed: 1, count: 12, corpus: CORPUS, corpusSize: 12 })
    const bodies = new Set(plan.calls.map(call => lastUserContent(call)))
    expect(bodies.size).toBe(12)
  })

  it('falls back to the whole corpus when the class has no members', () => {
    // A corpus with no `for_devs` rows cannot satisfy the `code` class; the
    // plan must still produce traffic rather than nothing.
    const plain: CorpusRow[] = CORPUS.map(row => ({ ...row, forDevs: false }))
    const plan = buildPlan('chat', { seed: 1, count: 4, corpus: plain, promptClass: 'code' })
    expect(plan.calls).toHaveLength(4)
    expect(plan.calls.every(call => lastUserContent(call).length > 0)).toBe(true)
  })
})

describe('agent scenario', () => {
  const plan = buildPlan('agent', {
    seed: 11, sessions: 2, turns: 3, parallelTools: 2, marker: '[[llmsim:research-3-tools seed=11]]',
  })

  it('defines MCP-shaped tools with JSON schemas', () => {
    const body = plan.calls[0]!.body as {
      tools: Array<{ type: string; function: { name: string; parameters: { type: string; required: string[] } } }>
    }
    expect(body.tools.length).toBeGreaterThan(0)
    expect(body.tools.every(tool => tool.type === 'function')).toBe(true)
    expect(body.tools.every(tool => tool.function.name.startsWith('mcp__'))).toBe(true)
    expect(body.tools.every(tool => tool.function.parameters.type === 'object')).toBe(true)
    expect(body.tools.every(tool => tool.function.parameters.required.length > 0)).toBe(true)
  })

  it('carries the upstream marker in the first user message of each session', () => {
    expect(messagesOf(plan.calls[0]!)[0]!.content).toContain('[[llmsim:research-3-tools seed=11]]')
    expect(messagesOf(plan.calls[3]!)[0]!.content).toContain('[[llmsim:research-3-tools seed=11]]')
  })

  it('builds multi-turn tool_use / tool_result loops', () => {
    // sessions=2, turns=3: index 1 is session 0's second turn.
    const messages = messagesOf(plan.calls[1]!)
    const assistant = messages.find(message => message.role === 'assistant')
    expect(assistant).toBeDefined()
    const calls = assistant!.tool_calls as Array<{
      id: string
      type: string
      function: { name: string }
    }>
    expect(calls).toHaveLength(2)
    expect(calls.every(call => call.type === 'function' && call.id.startsWith('call_'))).toBe(true)
    expect(calls.every(call => call.function.name.startsWith('mcp__'))).toBe(true)

    const toolResults = messages.filter(message => message.role === 'tool')
    expect(toolResults).toHaveLength(2)
    expect(toolResults.every(message =>
      typeof message.tool_call_id === 'string' && typeof message.content === 'string')).toBe(true)
    expect(toolResults.map(message => message.tool_call_id)).toEqual(calls.map(call => call.id))
  })

  it('creates one independent session id per conversation', () => {
    const sessions = new Set(plan.calls.map(call => call.tags.session))
    expect(sessions.size).toBe(2)
  })
})

describe('spend scenario', () => {
  it('records stop conditions and controls max_tokens', () => {
    const plan = buildPlan('spend', {
      seed: 5, count: 3, maxTokens: 100, targetTokens: 500, targetUsd: 0.5, maxCalls: 3,
    })
    expect(plan.stop).toEqual({ targetTokens: 500, targetUsd: 0.5, maxCalls: 3 })
    expect(plan.calls).toHaveLength(3)
    const maxTokens = plan.calls.map(call => (call.body as { max_tokens: number }).max_tokens)
    expect(maxTokens).toEqual([100, 101, 102])
  })
})

describe('weighted mixed scenario', () => {
  it('distributes calls by the provided weights and includes admin targets', () => {
    const plan = buildPlan('mixed', { seed: 9, count: 20, weights: 'chat=.5,duplicate=.25,admin=.25' })
    expect(plan.calls).toHaveLength(20)
    const counts = new Map<string, number>()
    for (const call of plan.calls) counts.set(call.tags.scenario, (counts.get(call.tags.scenario) ?? 0) + 1)
    expect(counts.get('chat')).toBe(10)
    expect(counts.get('duplicate')).toBe(5)
    expect(counts.get('admin')).toBe(5)
    expect(counts.has('agent')).toBe(false)

    const adminPaths = new Set(plan.calls.filter(call => call.tags.scenario === 'admin').map(call => call.path))
    for (const path of ['/v1/models', '/metrics', '/healthz', '/admin/api/admin/status']) {
      expect(adminPaths.has(path)).toBe(true)
    }
    expect(plan.calls.filter(call => call.tags.scenario === 'admin').every(call => call.method === 'GET')).toBe(true)
  })

  it('uses a default mix that still exercises admin endpoints', () => {
    const plan = buildPlan('mixed', { seed: 10, count: 10 })
    expect(plan.calls).toHaveLength(10)
    expect(plan.calls.some(call => call.tags.scenario === 'admin')).toBe(true)
  })
})

describe('jsonSchema', () => {
  it('describes the exact machine envelope shape', () => {
    const schema = jsonSchema() as {
      required: string[]
      properties: Record<string, { properties?: Record<string, { properties?: Record<string, unknown> }> }>
    }
    expect(schema.required).toEqual(['schemaVersion', 'ok', 'data', 'meta'])
    expect(Object.keys(schema.properties)).toEqual(['schemaVersion', 'ok', 'data', 'meta', 'error', 'next'])
    const data = schema.properties.data.properties!
    expect(Object.keys(data)).toEqual(['scenario', 'summary', 'perCall', 'phases', 'fallback'])
    const meta = schema.properties.meta.properties!
    expect(Object.keys(meta)).toEqual([
      'seed', 'durationMs', 'upstreamKind', 'upstreamVersion',
      'cacheRegime', 'prefixShape', 'cacheRepeatRate', 'corpusSize', 'corpusPath',
    ])
  })

  it('declares the cache observation fields on the summary', () => {
    const schema = jsonSchema() as {
      properties: { data: { properties: { summary: { properties: Record<string, unknown> } } } }
    }
    const summary = schema.properties.data.properties.summary.properties
    for (const field of [
      'cacheHits', 'cacheMisses', 'cacheBypasses', 'cacheOff',
      'distinctPrefixes', 'providerCachedTokens',
    ]) {
      expect(summary[field], field).toBeDefined()
    }
  })
})

describe('report rendering', () => {
  function result(overrides: Partial<RunResult> = {}): RunResult {
    const call = (id: string): CallOutcome => ({
      id,
      scenario: 'chat',
      session: `chat-${id}`,
      method: 'POST',
      path: '/v1/chat/completions',
      status: 200,
      ok: true,
      latencyMs: 10,
      wireValid: true,
    })
    return {
      scenario: 'chat',
      seed: 7,
      durationMs: 123,
      upstreamKind: 'inline',
      upstreamVersion: '0.0.0',
      ok: true,
      summary: {
        calls: 2,
        completed: 2,
        failed: 0,
        validationFailures: 0,
        cleanRate: 1,
        totalTokens: 20,
        promptTokens: 10,
        completionTokens: 10,
        estimatedUsd: 0.00001,
        throughputPerSec: 16,
        budgetWarnings: 0,
        budgetRefusals: 0,
        budget402: 0,
        budget429: 0,
        cacheHits: 0,
        cacheMisses: 2,
        cacheBypasses: 0,
        cacheOff: 0,
        distinctPrefixes: 2,
        providerCachedTokens: null,
        latency: summariseSamples([10, 20]),
        ttft: summariseSamples([]),
        itl: summariseSamples([]),
      },
      perCall: [call('b'), call('a')],
      phases: [
        { phase: 'upstream', count: 2, meanMs: 5, p50: 4, p90: 6, p99: 6 },
        { phase: 'auth', count: 2, meanMs: 1, p50: 1, p90: 1, p99: 1 },
      ],
      ...overrides,
    }
  }

  it('renders the exact envelope shape with sorted collections', () => {
    const envelope = renderEnvelope(result())
    expect(Object.keys(envelope)).toEqual(['schemaVersion', 'ok', 'data', 'meta'])
    expect(envelope.schemaVersion).toBe(1)
    expect(envelope.ok).toBe(true)
    expect(envelope.meta).toEqual({ seed: 7, durationMs: 123, upstreamKind: 'inline', upstreamVersion: '0.0.0' })
    expect(envelope.data.perCall?.map(call => call.id)).toEqual(['a', 'b'])
    expect(envelope.data.phases?.map(phase => phase.phase)).toEqual(['auth', 'upstream'])
    expect('error' in envelope).toBe(false)
    expect('next' in envelope).toBe(false)
  })

  it('includes fallback, error and sorted next hints when provided', () => {
    const envelope = renderEnvelope(result({
      ok: false,
      fallback: { from: 'llmsim', to: 'inline', reason: 'binding missing' },
      error: { code: 'network', message: 'refused', retryable: true },
      next: ['z hint', 'a hint'],
    }))
    expect(envelope.data.fallback).toEqual({ from: 'llmsim', to: 'inline', reason: 'binding missing' })
    expect(envelope.error?.code).toBe('network')
    expect(envelope.next).toEqual(['a hint', 'z hint'])
  })

  it('omits optional perCall/phases when absent', () => {
    const envelope = renderEnvelope(result({ perCall: undefined, phases: undefined }))
    expect('perCall' in envelope.data).toBe(false)
    expect('phases' in envelope.data).toBe(false)
  })

  it('carries the declared cache regime into the envelope metadata', () => {
    const envelope = renderEnvelope(result({
      cacheRegime: 'cold', prefixShape: 'shared', corpusSize: 8, corpusPath: '/tmp/prompts.csv',
    }))
    expect(envelope.meta.cacheRegime).toBe('cold')
    expect(envelope.meta.prefixShape).toBe('shared')
    expect(envelope.meta.corpusSize).toBe(8)
    expect(envelope.meta.corpusPath).toBe('/tmp/prompts.csv')
  })

  it('never sends client-side stream_options (the gateway requests usage itself)', () => {
    // Not a refusal any more: the corpus omits the field so identical
    // calls stay byte-identical. This asserts the corpus, not the gateway.
    const plan = buildPlan('chat', { count: 4, streamRatio: 1, seed: 7 })
    for (const call of plan.calls) {
      expect(call.stream).toBe(true)
      expect(JSON.stringify(call.body)).not.toContain('stream_options')
      expect(JSON.stringify(call.body)).not.toContain('include_usage')
    }
  })

  it('plans the budget scenario as five ordered phases with a stable tag', () => {
    const plan = buildPlan('budget', {
      seed: 5, count: 10, model: 'gpt-4o-mini',
      warnUsd: 0.01, hardUsd: 1, rpm: 2, tpm: 100, budgetTag: 'perf-tag',
    })
    expect(plan.calls).toHaveLength(10)
    expect(new Set(plan.calls.map(call => call.tags.kind))).toEqual(
      new Set(['warmup', 'warn', 'hard', 'rpm', 'tpm']),
    )
    for (const call of plan.calls) {
      expect(call.tags.scenario).toBe('budget')
      expect(call.tags.tenant).toBe('perf-tag')
      expect(call.path).toBe('/v1/chat/completions')
    }
    expect(buildPlan('budget', {
      seed: 5, count: 10, model: 'gpt-4o-mini',
      warnUsd: 0.01, hardUsd: 1, rpm: 2, tpm: 100, budgetTag: 'perf-tag',
    })).toEqual(plan)
  })

  it('renders a deterministic human Markdown table', () => {
    const markdown = renderMarkdown(result())
    expect(markdown).toContain('# perf-traffic report')
    expect(markdown).toContain('| Scenario | chat |')
    expect(markdown).toContain('| auth |')
    expect(markdown).toContain('| a |')
    expect(markdown.indexOf('| a |')).toBeLessThan(markdown.indexOf('| b |'))
    expect(renderMarkdown(result())).toBe(markdown)
  })

  it('always shows the cache observation, even when nothing was cached', () => {
    const markdown = renderMarkdown(result())
    expect(markdown).toContain('## Cache observation')
    expect(markdown).toContain('| L1 hits | 0 |')
    expect(markdown).toContain('| Distinct L0 prefixes | 2 |')
    expect(markdown).toContain('| Provider cached tokens | not reported |')
  })
})
