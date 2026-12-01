import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { estimateTextTokens } from '@aifudogs/gateway-core'
import type { ChatMessage } from '@aifudogs/gateway-core'
import {
  applyAnthropicBreakpoints,
  applyOpenAiCacheFields,
  anthropicPrefixInput,
  breakEvenReads,
  cacheEconomics,
  cacheKey,
  cacheableTokens,
  canonicalRequestHash,
  canonicalRequestText,
  checkMinPrefix,
  formatFindings,
  lintPrefix,
  lintSegmentation,
  MemoryCacheStore,
  planPrefix,
  prefixHashFor,
  segmentPrefix,
  SingleFlight,
} from '@aifudogs/gateway-cache'
import type { AnthropicBody, CacheEntry, PrefixInput } from '@aifudogs/gateway-cache'

/** Segmentation, the plan, the wire adapters, the store and economics. */

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>

const system: ChatMessage = { role: 'system', content: 'You are a careful enterprise assistant.' }

describe('stable/variable segmentation', () => {
  it('keeps the earlier turns in the stable prefix as a conversation grows', () => {
    const turn1 = segmentPrefix([system, { role: 'user', content: 'first question' }])
    const turn2 = segmentPrefix([
      system,
      { role: 'user', content: 'first question' },
      { role: 'assistant', content: 'first answer' },
      { role: 'user', content: 'second question' },
    ])
    expect(turn2.stableText.startsWith(turn1.stableText)).toBe(true)
    expect(turn1.variableMessages.map(message => message.content)).toEqual(['first question'])
    expect(turn2.variableMessages.map(message => message.content)).toEqual(['second question'])
  })

  it('produces a byte-identical stable segment for the same history', () => {
    const messages: ChatMessage[] = [
      system,
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ]
    const first = segmentPrefix(messages)
    const second = segmentPrefix(structuredClone(messages))
    expect(first.stableText).toBe(second.stableText)
    expect(prefixHashFor('acme', first.stableText)).toBe(prefixHashFor('acme', second.stableText))
  })

  it('includes tool definitions in the stable text', () => {
    const withTools = segmentPrefix([system, { role: 'user', content: 'q' }], {
      tools: [{ name: 'search' }],
    })
    const without = segmentPrefix([system, { role: 'user', content: 'q' }])
    expect(withTools.stableText).not.toBe(without.stableText)
    expect(prefixHashFor('acme', withTools.stableText)).not.toBe(prefixHashFor('acme', without.stableText))
  })

  it('has exactly one prefix hash: prefixHashFor, never a field on the segmentation', () => {
    const source = readFileSync(new URL('../src/prefix.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('createHash')
    expect(source).not.toContain('prefixHash')
    const segmentation = segmentPrefix([system, { role: 'user', content: 'q' }])
    expect(Object.keys(segmentation)).toEqual([
      'stableMessages',
      'variableMessages',
      'stableText',
      'variableText',
    ])
  })

  it('namespaces the prefix hash so two tenants never share one', () => {
    const segmentation = segmentPrefix([
      system,
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'q2' },
    ])
    const acme = prefixHashFor('tenant/acme', segmentation.stableText)
    expect(prefixHashFor('tenant/other', segmentation.stableText)).not.toBe(acme)
    // Deterministic: the same (namespace, text) is byte-identical every time.
    expect(prefixHashFor('tenant/acme', segmentation.stableText)).toBe(acme)
  })
})

describe('the cache plan (D-C3, D-C4)', () => {
  const input: PrefixInput = {
    system: 'You are helpful.',
    tools: [{ name: 'search' }, { name: 'lookup' }],
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'answer' },
      { role: 'user', content: 'second' },
    ],
  }

  it('binds the prefix hash to the tenant namespace', () => {
    const acme = planPrefix(input, { namespace: 'acme', style: 'anthropic' })
    const globex = planPrefix(input, { namespace: 'globex', style: 'anthropic' })
    expect(acme.prefixHash).not.toBe(globex.prefixHash)
    expect(acme.stableText).toBe(globex.stableText)
  })

  it('covers the tool schema in the prefix hash', () => {
    const withTools = planPrefix({ ...input, tools: [{ name: 'search' }] }, { namespace: 'acme', style: 'openai' })
    const withOtherTools = planPrefix({ ...input, tools: [{ name: 'fetch' }] }, { namespace: 'acme', style: 'openai' })
    const withoutTools = planPrefix({ messages: input.messages }, { namespace: 'acme', style: 'openai' })
    expect(withTools.prefixHash).not.toBe(withOtherTools.prefixHash)
    expect(withTools.prefixHash).not.toBe(withoutTools.prefixHash)
    expect(withTools.toolSchemaHash).not.toBe(withOtherTools.toolSchemaHash)
  })

  it('emits three positions for tools, system and history', () => {
    const plan = planPrefix(input, { namespace: 'acme', style: 'anthropic', policy: { minPrefixTokens: 0 } })
    expect(plan.targets).toEqual({ system: true, toolIndex: 1, lastStableMessageIndex: 1 })
    expect(plan.breakpointCount).toBe(3)
  })

  it('caps the markers at the provider budget', () => {
    const plan = planPrefix(input, { namespace: 'acme', style: 'anthropic', policy: { minPrefixTokens: 0, maxBreakpoints: 1 } })
    expect(plan.breakpointCount).toBe(1)
    expect(plan.targets).toEqual({ system: false, toolIndex: 1 })
  })

  it('names the missing stable region when there is nothing to mark', () => {
    const plan = planPrefix({ messages: [{ role: 'user', content: 'hi' }] }, { namespace: 'acme', style: 'openai' })
    expect(plan.eligible).toBe(false)
    expect(plan.breakpointCount).toBe(0)
    // The operator action is "add a stable region", not "grow the prefix": the
    // two cases must not share one message.
    expect(plan.reason).toMatch(/no stable prefix/)
  })

  it('names the minimum when the stable region is too small', () => {
    const plan = planPrefix(
      { messages: [{ role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }] },
      { namespace: 'acme', style: 'openai' },
    )
    expect(plan.eligible).toBe(false)
    // A system message on the canonical request is a stable boundary too
    // (D-C4), so this case has both the system and the history position.
    expect(plan.breakpointCount).toBe(2)
    expect(plan.targets).toEqual({ system: true, lastStableMessageIndex: 0 })
    expect(plan.reason).toMatch(/below the 1024-token cache minimum/)
  })

  it('never makes an empty prefix eligible, even at a zero minimum', () => {
    const plan = planPrefix(
      { messages: [{ role: 'user', content: 'hi' }] },
      { namespace: 'acme', style: 'openai', policy: { minPrefixTokens: 0 } },
    )
    expect(plan.eligible).toBe(false)
    expect(plan.breakpointCount).toBe(0)
  })

  it('takes the cacheable-region increment from the policy', () => {
    const plan = planPrefix(input, { namespace: 'acme', style: 'openai', policy: { increment: 64 } })
    expect(plan.increment).toBe(64)
    expect(cacheableTokens(256, plan)).toBe(256)
    expect(cacheableTokens(250, plan)).toBe(192)
  })

  it('rejects a non-positive increment instead of dividing by zero', () => {
    expect(() => planPrefix(input, { namespace: 'acme', style: 'openai', policy: { increment: 0 } }))
      .toThrow(/cache increment/)
  })

  it('marks nothing for a provider with no cache mechanism', () => {
    const plan = planPrefix(input, { namespace: 'acme', style: 'none', policy: { minPrefixTokens: 0 } })
    expect(plan.eligible).toBe(false)
    expect(plan.breakpointCount).toBe(0)
  })
})

describe('the Anthropic adapter (D-C1, D-C4)', () => {
  it('places markers at the end of the system and tool regions', () => {
    const body = fixture('anthropic-request') as unknown as AnthropicBody
    const plan = planPrefix(anthropicPrefixInput(body), {
      namespace: 'acme',
      style: 'anthropic',
      policy: { minPrefixTokens: 1_024 },
    })
    const result = applyAnthropicBreakpoints(body, plan, { ttl: '5m' })
    expect(result.skipped).toBeUndefined()
    expect(result.breakpoints).toBe(2)
    expect(result.body).toEqual(fixture('anthropic-request.expected'))
    // The input is untouched.
    expect((body.system as Array<Record<string, unknown>>).at(-1)?.cache_control).toBeUndefined()
  })

  it('marks the last stable message when the conversation has history', () => {
    const body: AnthropicBody = {
      system: 'You are helpful.',
      tools: [{ name: 'search' }],
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'answer' },
        { role: 'user', content: 'second' },
      ],
    }
    const plan = planPrefix(anthropicPrefixInput(body), {
      namespace: 'acme',
      style: 'anthropic',
      policy: { minPrefixTokens: 0 },
    })
    const result = applyAnthropicBreakpoints(body, plan, { ttl: '1h' })
    expect(result.breakpoints).toBe(3)
    const blocks = result.body.messages![1]!.content as Array<Record<string, unknown>>
    expect(blocks.at(-1)?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
  })

  it('keeps a client-supplied marker instead of replacing it', () => {
    const body: AnthropicBody = {
      system: [{ type: 'text', text: 'long enough prefix '.repeat(200), cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: 'hi' }],
    }
    const plan = planPrefix(anthropicPrefixInput(body), { namespace: 'acme', style: 'anthropic' })
    const result = applyAnthropicBreakpoints(body, plan, { ttl: '5m' })
    expect(result.body.system).toEqual([
      { type: 'text', text: 'long enough prefix '.repeat(200), cache_control: { type: 'ephemeral', ttl: '1h' } },
    ])
  })

  it('does not mark a prefix below the provider minimum', () => {
    const body: AnthropicBody = { system: 'short prompt', messages: [{ role: 'user', content: 'hi' }] }
    const plan = planPrefix(anthropicPrefixInput(body), { namespace: 'acme', style: 'anthropic' })
    const result = applyAnthropicBreakpoints(body, plan)
    expect(result.skipped).toBe('below-minimum')
    expect(result.breakpoints).toBe(0)
  })
})

describe('the OpenAI adapter (D-C1)', () => {
  const body = {
    model: 'gpt',
    messages: [
      { role: 'system', content: 'long enough prefix '.repeat(200) },
      { role: 'user', content: 'hi' },
    ],
  }
  const plan = planPrefix(
    { messages: body.messages as ChatMessage[] },
    { namespace: 'acme', style: 'openai', policy: { minPrefixTokens: 0 } },
  )

  it('sets the routing key in implicit mode without provider-specific options', () => {
    const result = applyOpenAiCacheFields(body, plan, { mode: 'implicit', supportsOptions: false })
    expect(result.changed).toBe(true)
    expect(result.body.prompt_cache_key).toBe(plan.prefixHash)
    expect(result.body.prompt_cache_options).toBeUndefined()
  })

  it('adds the options and the breakpoint in explicit mode', () => {
    const result = applyOpenAiCacheFields(body, plan, { mode: 'explicit', ttl: '12h', supportsOptions: true })
    expect(result.body.prompt_cache_options).toEqual({ mode: 'explicit', ttl: '12h' })
    const messages = result.body.messages as Array<Record<string, unknown>>
    // The boundary is the end of the stable prefix, which here is the system
    // message; the new user turn is not stable and must not be marked. The
    // marker sits on the content block, which is what the provider reads.
    const stableBlocks = messages[0]?.content as Array<Record<string, unknown>>
    expect(stableBlocks.at(-1)?.prompt_cache_breakpoint).toEqual({ type: 'ephemeral' })
    expect(messages.at(-1)?.content).toBe('hi')
  })

  it('keeps a client-supplied routing key', () => {
    const result = applyOpenAiCacheFields({ ...body, prompt_cache_key: 'client-key' }, plan, {})
    expect(result.body.prompt_cache_key).toBe('client-key')
  })
})

describe('canonical request identity (D-C3, D-C7)', () => {
  const base = {
    requestId: 'req_a',
    model: 'tier-fast',
    stream: false,
    messages: [{ role: 'user' as const, content: 'hello' }],
    metadata: new Map<string, unknown>(),
  }

  it('ignores the request id, the streaming flag and the user field', () => {
    const a = canonicalRequestHash({ ...base, requestId: 'req_a' })
    const b = canonicalRequestHash({ ...base, requestId: 'req_b', stream: true })
    const c = canonicalRequestHash({ ...base, parameters: { user: 'alice', temperature: 0 } })
    const d = canonicalRequestHash({ ...base, parameters: { user: 'bob', temperature: 0 } })
    expect(b).toBe(a)
    expect(c).toBe(d)
  })

  it('changes when a semantic parameter or the tools change', () => {
    const cold = canonicalRequestHash({ ...base, parameters: { temperature: 0 } })
    const warm = canonicalRequestHash({ ...base, parameters: { temperature: 0.7 } })
    const withTools = canonicalRequestHash({
      ...base,
      parameters: { tools: [{ type: 'function', function: { name: 'search' } }] },
    })
    expect(cold).not.toBe(warm)
    expect(cold).not.toBe(withTools)
  })

  it('is insensitive to object key order', () => {
    const left = canonicalRequestText({
      ...base,
      parameters: { temperature: 0, topP: 1 },
    })
    const right = canonicalRequestText({
      ...base,
      parameters: { topP: 1, temperature: 0 },
    })
    expect(left).toBe(right)
  })

  it('binds the store key to the served target and the namespace', () => {
    const requestHash = canonicalRequestHash(base)
    const acme = cacheKey({ saltVersion: 1, invalidationId: '1', namespace: 'acme', provider: 'openai', servedModel: 'gpt', requestHash })
    const globex = cacheKey({ saltVersion: 1, invalidationId: '1', namespace: 'globex', provider: 'openai', servedModel: 'gpt', requestHash })
    const otherTarget = cacheKey({ saltVersion: 1, invalidationId: '1', namespace: 'acme', provider: 'azure', servedModel: 'gpt', requestHash })
    expect(new Set([acme, globex, otherTarget]).size).toBe(3)
  })
})

describe('the L1 store (D-C5)', () => {
  const entry = (overrides: Partial<CacheEntry> = {}): CacheEntry => ({
    key: 'k',
    namespace: 'acme',
    storedAt: 0,
    expiresAt: 1_000,
    bytes: 1,
    model: 'tier-fast',
    provider: 'openai',
    servedModel: 'gpt',
    chunks: [{ type: 'finish', reason: 'stop' }],
    ...overrides,
  })

  it('expires an entry at its TTL', async () => {
    let now = 0
    const store = new MemoryCacheStore({ now: () => now })
    await store.set(entry())
    expect(await store.get('k')).toBeDefined()
    now = 1_001
    expect(await store.get('k')).toBeUndefined()
    expect(store.stats().evictions).toBe(1)
  })

  it('evicts the least recently used entry past the bound', async () => {
    const store = new MemoryCacheStore({ maxEntries: 2, now: () => 0 })
    await store.set(entry({ key: 'a' }))
    await store.set(entry({ key: 'b' }))
    await store.get('a')
    await store.set(entry({ key: 'c' }))
    expect(await store.get('b')).toBeUndefined()
    expect(await store.get('a')).toBeDefined()
    expect(await store.get('c')).toBeDefined()
  })

  it('purges one namespace and leaves the others', async () => {
    const store = new MemoryCacheStore({ now: () => 0 })
    await store.set(entry({ key: 'a', namespace: 'acme' }))
    await store.set(entry({ key: 'b', namespace: 'globex' }))
    expect(await store.deleteNamespace('acme')).toBe(1)
    expect(await store.get('a')).toBeUndefined()
    expect(await store.get('b')).toBeDefined()
  })
})

describe('single-flight (D-C5)', () => {
  it('runs the work once for a leader and its followers', async () => {
    const flight = new SingleFlight<number>()
    let calls = 0
    const leader = flight.begin('k')
    const followers = [flight.begin('k'), flight.begin('k')]
    const work = async (): Promise<number> => {
      calls++
      return 42
    }
    if (leader.role !== 'leader') throw new Error('expected a leader')
    leader.complete(await work())
    const values = await Promise.all(followers.map(follower => (follower.role === 'follower' ? follower.result : undefined)))
    expect(calls).toBe(1)
    expect(values).toEqual([42, 42])
  })

  it('abandons a leader that passes the deadline', async () => {
    const flight = new SingleFlight<number>({ timeoutMs: 5 })
    const leader = flight.begin('k')
    if (leader.role !== 'leader') throw new Error('expected a leader')
    const follower = flight.begin('k')
    if (follower.role !== 'follower') throw new Error('expected a follower')
    // The leader never completes; the follower must not hang.
    expect(await follower.result).toBeUndefined()
    leader.complete(42)
  })
})

describe('the min-prefix check', () => {
  it('warns below the minimum and rounds the cacheable region', () => {
    const below = checkMinPrefix(900)
    expect(below.cacheable).toBe(false)
    expect(below.warning).toMatch(/below the 1024-token cache minimum/)
    expect(below.cacheableTokens).toBe(896)

    const above = checkMinPrefix(2_000)
    expect(above.cacheable).toBe(true)
    expect(above.cacheableTokens).toBe(1_920)
    expect(above.warning).toBeUndefined()
  })
})

describe('the prefix linter', () => {
  it('flags volatile tokens in the stable prefix with the exact span', () => {
    const text = [
      'You are helpful.',
      'Generated at 2026-11-10T12:34:56Z.',
      'Session 3f2b8c1e-9a4d-4e2f-8b1c-2d3e4f5a6b7c.',
      'Trace req_abc123def456 for support.',
    ].join('\n')
    const findings = lintPrefix(text)
    expect(findings.map(finding => finding.kind)).toEqual(['timestamp', 'uuid', 'request-id'])
    for (const finding of findings) {
      expect(text.slice(finding.start, finding.end)).toBe(finding.text)
    }
    expect(findings[0]).toMatchObject({ line: 2, column: 14 })
    expect(formatFindings(findings)).toContain('2:14 timestamp')
  })

  it('reports only the stable region, not the new user turn', () => {
    const segmentation = segmentPrefix([
      { role: 'system', content: 'Stable at 2026-11-10T12:00:00Z.' },
      { role: 'user', content: 'Answer at 2026-11-10T12:00:01Z.' },
    ])
    const findings = lintSegmentation(segmentation)
    expect(findings).toHaveLength(1)
    expect(findings[0]?.text).toBe('2026-11-10T12:00:00Z')
  })

  it('reports a clean prefix as clean', () => {
    expect(lintPrefix('You are a careful enterprise assistant.')).toEqual([])
    expect(formatFindings([])).toMatch(/no volatile tokens/)
  })
})

describe('the cache economics advisor', () => {
  it('matches the worked example', () => {
    expect(breakEvenReads({ writeMultiplier: 1.25, readMultiplier: 0.1 })).toEqual({ exact: 0.2777777777777778, reads: 1 })
    expect(breakEvenReads({ writeMultiplier: 2.0, readMultiplier: 0.1 }).reads).toBe(2)
    expect(breakEvenReads({ writeMultiplier: 2.5, readMultiplier: 0.1 }).reads).toBe(2)

    const scenario = {
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      inputPer1M: 10,
      prefixTokens: 100_000,
      calls: 5,
    }
    const result = cacheEconomics(scenario)
    expect(result.noCache.micros).toBe(5_000_000)   // 5 × $1.00
    expect(result.cached.micros).toBe(1_650_000)    // $1.25 + 4 × $0.10
    expect(result.savings.micros).toBe(3_350_000)
    expect(result.worthwhile).toBe(true)
  })

  it('says caching loses money for a single call', () => {
    const result = cacheEconomics({
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      inputPer1M: 10,
      prefixTokens: 100_000,
      calls: 1,
    })
    expect(result.cached.micros).toBe(1_250_000)
    expect(result.worthwhile).toBe(false)
    expect(result.savings.micros).toBe(-250_000)
  })
})

describe('CJK-aware default estimate', () => {
  // No injected countTokens: these exercise plan.ts's default (core's estimateTokens).
  const cjkMessages: readonly ChatMessage[] = [
    { role: 'system', content: '你好世界' },
    { role: 'user', content: 'hi' },
  ]
  const asciiMessages: readonly ChatMessage[] = [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'hi' },
  ]

  it('counts a CJK stable prefix exactly as the ledger does', () => {
    const plan = planPrefix({ messages: cjkMessages }, { namespace: 'acme', style: 'openai' })
    // stableText is "system\u0000你好世界" (11 chars). Before the fix the cache
    // default was ceil(11 / 4) === 3; the ledger counts CJK 1:1 === 6.
    expect(plan.stableTokens).toBe(estimateTextTokens(plan.stableText))
    expect(plan.stableTokens).toBeGreaterThan(Math.ceil(plan.stableText.length / 4))
  })

  it('keeps ASCII parity with the ledger', () => {
    const plan = planPrefix({ messages: asciiMessages }, { namespace: 'acme', style: 'openai' })
    expect(plan.stableTokens).toBe(estimateTextTokens(plan.stableText))
  })
})
