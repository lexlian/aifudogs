// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import type { GatewayRequest, Principal, StreamChunk } from '@aifudogs/gateway-core'
import type { CacheEntry, CacheStore, L1Policy } from '@aifudogs/gateway-cache'
import { canonicalRequestHash, isCacheable, MemoryCacheStore } from '@aifudogs/gateway-cache'
import {
  cacheDecision,
  createMemoryErrorSink,
  createRequestScope,
  GatewayRuntime,
  setGuardrailFacts,
  setResponseChunks,
} from '@aifudogs/gateway-plugin'
import type { RequestScope } from '@aifudogs/gateway-plugin'
import {
  cacheEntryFor,
  cacheResponsePlugin,
  publishableResponse,
  stableCacheRequest,
  toCachedResponse,
  uncacheableReason,
} from '../src/cache-response.ts'
import type { CacheWriteDefer } from '../src/cache-response.ts'

/**
 * The response cache's decision and write paths (D-C5, D-C7).
 *
 * A stored answer is a correctness surface, so every case here is about what
 * must **not** be stored or served: a request that is not a plain completion, a
 * response that did not end normally, a lookup that misses its deadline.
 */

const principal: Principal = { tenant: 'acme', principalId: 'user-1', roles: [] }

/** A request the runtime can run. */
function request(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return {
    requestId: 'req-1',
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'hello' }],
    stream: false,
    metadata: new Map(),
    action: 'chat:complete',
    ...overrides,
  }
}

/** A request with a resolved route. */
function routed(overrides: Partial<GatewayRequest> = {}): GatewayRequest {
  return request({ route: { model: 'mock-chat', provider: 'mock' }, ...overrides })
}

/** A store that answers from a fixed entry and records what it was asked. */
function storeWith(entry: CacheEntry | undefined, writes: CacheEntry[] = []): CacheStore {
  return {
    async get(): Promise<CacheEntry | undefined> {
      return entry
    },
    async set(stored: CacheEntry): Promise<void> {
      writes.push(stored)
    },
    async deleteNamespace(): Promise<number> {
      return 0
    },
    stats() {
      return { hits: 0, misses: 0, stores: writes.length, evictions: 0, entries: writes.length, bytes: 0 }
    },
  }
}

/** A stored entry, complete enough to be served. */
function entry(overrides: Partial<CacheEntry> = {}): CacheEntry {
  return {
    key: 'k',
    namespace: 'acme',
    storedAt: 0,
    expiresAt: 60_000,
    bytes: 10,
    model: 'mock-chat',
    provider: 'mock',
    servedModel: 'mock-chat-2026',
    chunks: [{ type: 'finish', reason: 'stop' }],
    ...overrides,
  }
}

/** A scope with the tenant's derived namespace. */
async function scopeOf(ctx: Context): Promise<RequestScope> {
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  return handle.scope
}

interface RunOptions {
  store?: CacheStore
  l1?: L1Policy
  lookupTimeoutMs?: number
  writeTimeoutMs?: number
  defer?: CacheWriteDefer
}

/** Run one phase of the response cache plugin over a fresh scope. */
async function run(
  parsed: GatewayRequest,
  phase: 'route' | 'complete',
  options: RunOptions = {},
): Promise<RequestScope> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(cacheResponsePlugin({
    ...(options.store !== undefined ? { store: options.store } : {}),
    l1: options.l1 ?? { enabled: true },
    ...(options.lookupTimeoutMs !== undefined ? { lookupTimeoutMs: options.lookupTimeoutMs } : {}),
    ...(options.writeTimeoutMs !== undefined ? { writeTimeoutMs: options.writeTimeoutMs } : {}),
    ...(options.defer !== undefined ? { defer: options.defer } : {}),
  }))
  await runtime.ready()
  const scope = await scopeOf(ctx)
  await runtime.run(scope, parsed, [phase])
  return scope
}

/** Run the lookup and then the write half over one scope, with facts set in between. */
async function runBothHalves(
  parsed: GatewayRequest,
  options: RunOptions & { afterLookup?: (scope: RequestScope) => void },
): Promise<RequestScope> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(cacheResponsePlugin({
    ...(options.store !== undefined ? { store: options.store } : {}),
    l1: options.l1 ?? { enabled: true },
    ...(options.writeTimeoutMs !== undefined ? { writeTimeoutMs: options.writeTimeoutMs } : {}),
    ...(options.defer !== undefined ? { defer: options.defer } : {}),
  }))
  await runtime.ready()
  const scope = await scopeOf(ctx)
  await runtime.run(scope, parsed, ['route'])
  options.afterLookup?.(scope)
  await runtime.run(scope, parsed, ['complete'])
  return scope
}

describe('what the response cache refuses to store (D-C5)', () => {
  it('names the one reason a request is not cacheable', () => {
    expect(uncacheableReason(request())).toBeUndefined()
    expect(uncacheableReason(request({ action: 'embedding' }))).toBe('the action is not a chat completion')
    expect(uncacheableReason(request({ parameters: { tools: [{ type: 'function' }] } }))).toBe('the request carries tool definitions')
    expect(uncacheableReason(request({ parameters: { tools: [] } }))).toBeUndefined()
    expect(uncacheableReason(request({ parameters: { toolChoice: 'auto' } }))).toBe('the request carries a tool choice')
    expect(uncacheableReason(request({ parameters: { temperature: 0.2 } }))).toBe('the sampling temperature is above zero')
    expect(uncacheableReason(request({ parameters: { temperature: 0 } }))).toBeUndefined()
    expect(uncacheableReason(request(), true)).toBe('a guardrail terminated the request')
  })

  it('bypasses the lookup when the route phase resolved no route', async () => {
    const scope = await run(request(), 'route', { store: storeWith(entry()) })
    expect(cacheDecision(scope)).toMatchObject({ mode: 'bypass', key: '', reason: 'no route resolved' })
  })

  it('bypasses the lookup for a request that is not a plain completion', async () => {
    const scope = await run(routed({ parameters: { temperature: 0.7 } }), 'route', { store: storeWith(entry()) })
    expect(cacheDecision(scope)).toMatchObject({ mode: 'bypass', reason: 'the sampling temperature is above zero' })
  })

  it('does not consult the store when L1 is disabled or unwired', async () => {
    let reads = 0
    const store: CacheStore = { ...storeWith(entry()), async get() { reads++; return undefined } }
    expect(cacheDecision(await run(routed(), 'route', { store, l1: { enabled: false } }))).toBeUndefined()
    expect(cacheDecision(await run(routed(), 'route'))).toBeUndefined()
    expect(reads).toBe(0)
  })

  it('serves a stored entry and records the target that produced it', async () => {
    const scope = await run(routed(), 'route', {
      store: storeWith(entry({ targetId: 'mock-a', usage: { inputTokens: 3, outputTokens: 6 } })),
    })
    expect(cacheDecision(scope)).toMatchObject({
      mode: 'hit',
      entry: { model: 'mock-chat', servedModel: 'mock-chat-2026', targetId: 'mock-a', usage: { inputTokens: 3, outputTokens: 6 } },
    })

    // An entry stored without a target or a usage block carries neither key.
    const bare = await run(routed(), 'route', { store: storeWith(entry()) })
    expect(cacheDecision(bare)?.entry).not.toHaveProperty('targetId')
    expect(cacheDecision(bare)?.entry).not.toHaveProperty('usage')
  })

  it('treats a lookup that misses its deadline as a miss, not a stall', async () => {
    const store: CacheStore = {
      get: () => new Promise<CacheEntry | undefined>(() => { /* never settles */ }),
      async set(): Promise<void> { /* unused */ },
      async deleteNamespace(): Promise<number> { return 0 },
      stats() { return { hits: 0, misses: 0, stores: 0, evictions: 0, entries: 0, bytes: 0 } },
    }
    const scope = await run(routed(), 'route', { store, lookupTimeoutMs: 1 })
    expect(cacheDecision(scope)).toMatchObject({ mode: 'miss' })
  })

  it('stores a normally finished response under the key it looked up', async () => {
    const writes: CacheEntry[] = []
    const scope = await runBothHalves(routed({ usage: { inputTokens: 3, outputTokens: 6 } }), {
      store: storeWith(undefined, writes),
      afterLookup: (lookup) => {
        setResponseChunks(lookup, {
          chunks: [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: 'stop' }],
          streamed: false,
          bytes: 42,
          overflow: false,
        })
      },
    })
    expect(cacheDecision(scope)?.mode).toBe('miss')
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ key: cacheDecision(scope)?.key, model: 'mock-chat', provider: 'mock', bytes: 42 })
    expect(writes[0]?.usage).toEqual({ inputTokens: 3, outputTokens: 6 })
  })

  it('hands the write to defer instead of awaiting the store', async () => {
    const writes: CacheEntry[] = []
    const deferred: Array<{ label: string; bytes: number; task: () => Promise<void> }> = []
    const defer: CacheWriteDefer = (label, task, bytes) => {
      deferred.push({ label, bytes: bytes ?? 0, task })
    }
    await runBothHalves(routed({ usage: { inputTokens: 3, outputTokens: 6 } }), {
      store: storeWith(undefined, writes),
      defer,
      afterLookup: lookup => setResponseChunks(lookup, {
        chunks: [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: 'stop' }],
        streamed: false,
        bytes: 42,
        overflow: false,
      }),
    })
    // The phase returned without the store ever being called.
    expect(writes).toHaveLength(0)
    expect(deferred).toHaveLength(1)
    expect(deferred[0]?.label).toBe('cache.write')
    expect(deferred[0]?.bytes).toBe(42)
    await deferred[0]?.task()
    expect(writes).toHaveLength(1)
  })

  it('reports a wedged store write at its deadline, off the client path', async () => {
    const store: CacheStore = {
      ...storeWith(undefined),
      set: () => new Promise<void>(() => { /* the socket never answers */ }),
    }
    const deferred: Array<() => Promise<void>> = []
    await runBothHalves(routed(), {
      store,
      writeTimeoutMs: 5,
      defer: (_label, task) => { deferred.push(task) },
      afterLookup: lookup => setResponseChunks(lookup, {
        chunks: [{ type: 'finish', reason: 'stop' }],
        streamed: false,
        bytes: 10,
        overflow: false,
      }),
    })
    expect(deferred).toHaveLength(1)
    await expect(deferred[0]?.()).rejects.toThrow('the L1 store write timed out')
  })

  it('does not store a response the collector overflowed or the guardrail blocked', async () => {
    for (const blocked of [false, true]) {
      const writes: CacheEntry[] = []
      await runBothHalves(routed(), {
        store: storeWith(undefined, writes),
        afterLookup: (lookup) => {
          if (blocked) {
            setGuardrailFacts(lookup, {
              mode: 'block',
              action: 'block',
              surface: 'egressGuard',
              layer: 1,
              ruleIds: ['pii.credit-card'],
              hits: [],
              redactions: 0,
              policyVersion: 'rules-v1:test',
            })
          }
          setResponseChunks(lookup, {
            chunks: [{ type: 'finish', reason: 'stop' }],
            streamed: false,
            bytes: 10,
            overflow: !blocked,
          })
        },
      })
      expect(writes).toHaveLength(0)
    }
  })
})

describe('the entry a completed response produces (D-C6)', () => {
  const chunks: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: 'stop' }]

  it('refuses an entry for a disabled policy, an empty key or no route', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    expect(cacheEntryFor(routed(), scope, 'k', chunks, { l1: { enabled: false } })).toBeUndefined()
    expect(cacheEntryFor(routed(), scope, '', chunks, { l1: { enabled: true } })).toBeUndefined()
    expect(cacheEntryFor(request(), scope, 'k', chunks, { l1: { enabled: true } })).toBeUndefined()
  })

  it('refuses a streamed entry when the policy forbids streaming', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    expect(cacheEntryFor(routed(), scope, 'k', chunks, { l1: { enabled: true, streaming: false }, streamed: true })).toBeUndefined()
    expect(cacheEntryFor(routed(), scope, 'k', chunks, { l1: { enabled: true, streaming: false }, streamed: false })).toBeDefined()
  })

  it('refuses a response that did not end in a normal finish', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const l1 = { enabled: true }
    expect(cacheEntryFor(routed(), scope, 'k', [{ type: 'text-delta', index: 0, text: 'hi' }], { l1 })).toBeUndefined()
    expect(cacheEntryFor(routed(), scope, 'k', [{ type: 'finish', reason: 'cancelled' }], { l1 })).toBeUndefined()
    expect(cacheEntryFor(routed(), scope, 'k', [{ type: 'finish', reason: 'length' }], { l1 })).toBeDefined()
  })

  it('refuses an entry larger than the policy bound', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const l1 = { enabled: true, maxEntryBytes: 10 }
    expect(cacheEntryFor(routed(), scope, 'k', chunks, { l1, bytes: 11 })).toBeUndefined()
    expect(cacheEntryFor(routed(), scope, 'k', chunks, { l1, bytes: 10 })).toBeDefined()
  })

  it('stamps the TTL, the served target and the usage on the entry', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const stored = cacheEntryFor(
      routed({ usage: { inputTokens: 3, outputTokens: 6 }, route: { model: 'mock-chat', provider: 'mock', targetId: 'mock-a' } }),
      scope,
      'k',
      chunks,
      { l1: { enabled: true, ttlSeconds: 0 }, now: () => 1_000, bytes: 4 },
    )
    expect(stored).toMatchObject({ storedAt: 1_000, expiresAt: 2_000, bytes: 4, targetId: 'mock-a' })
    expect(stored?.usage).toEqual({ inputTokens: 3, outputTokens: 6 })
  })

  it('defaults the provider and the TTL when the policy and the route leave them out', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const stored = cacheEntryFor(request({ route: { model: 'mock-chat' } }), scope, 'k', chunks, { l1: { enabled: true }, now: () => 0 })
    expect(stored).toMatchObject({ provider: 'aifudogs', expiresAt: 300_000 })
    expect(stored).not.toHaveProperty('targetId')
  })
})

describe('what the flight may publish', () => {
  const good: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: 'stop' }]

  it('accepts exactly what the write path accepts, across the policy matrix', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const cases: Array<{
      name: string
      request: GatewayRequest
      chunks: StreamChunk[]
      options: Parameters<typeof publishableResponse>[2]
    }> = [
      { name: 'a normal stop', request: routed(), chunks: good, options: { l1: { enabled: true } } },
      { name: 'a length finish', request: routed(), chunks: [{ type: 'finish', reason: 'length' }], options: { l1: { enabled: true } } },
      { name: 'a cancelled stream', request: routed(), chunks: [...good.slice(0, 1), { type: 'finish', reason: 'cancelled' }], options: { l1: { enabled: true } } },
      { name: 'a response with no finish', request: routed(), chunks: good.slice(0, 1), options: { l1: { enabled: true } } },
      { name: 'streaming when the policy forbids it', request: routed(), chunks: good, options: { l1: { enabled: true, streaming: false }, streamed: true } },
      { name: 'an entry past the size bound', request: routed(), chunks: good, options: { l1: { enabled: true, maxEntryBytes: 10 }, bytes: 11 } },
      { name: 'a guardrail-terminated response', request: routed(), chunks: good, options: { l1: { enabled: true }, guardrailBlocked: true } },
      { name: 'a disabled layer', request: routed(), chunks: good, options: { l1: { enabled: false } } },
      { name: 'an uncacheable request', request: routed({ parameters: { temperature: 0.7 } }), chunks: good, options: { l1: { enabled: true } } },
    ]
    for (const testCase of cases) {
      const publishable = publishableResponse(testCase.request, testCase.chunks, testCase.options)
      const stored = cacheEntryFor(testCase.request, scope, 'k', testCase.chunks, testCase.options)
      expect(publishable, testCase.name).toBe(stored !== undefined)
    }
  })

  it('projects a replay from the store entry so usage, target and real timestamps survive', async () => {
    const ctx = new Context()
    const scope = await scopeOf(ctx)
    const request = routed({
      route: { model: 'mock-chat', provider: 'mock', targetId: 'mock-a' },
      usage: { inputTokens: 3, outputTokens: 6 },
    })
    const entry = cacheEntryFor(request, scope, 'k', good, { l1: { enabled: true }, now: () => 1_000 })
    expect(entry).toBeDefined()
    const replay = toCachedResponse(entry!)
    expect(replay).toEqual({
      chunks: good,
      model: 'mock-chat',
      provider: 'mock',
      servedModel: 'mock-chat',
      targetId: 'mock-a',
      usage: { inputTokens: 3, outputTokens: 6 },
      storedAt: 1_000,
      expiresAt: 301_000,
    })
  })
})

/**
 * one rule table for the lookup bypass and the write
 * refusal. The predicate lives in `cache/src/policy.ts`; this module only
 * re-exports thin wrappers over it.
 */
describe('one never-cache predicate', () => {
  const good: StreamChunk[] = [{ type: 'finish', reason: 'stop' }]

  /** Evaluate the write view with a normal response unless a case overrides it. */
  const writeReason = (
    target: GatewayRequest,
    response: Parameters<typeof isCacheable>[1] = {},
  ): string | undefined => isCacheable(target, { l1: { enabled: true }, chunks: good, key: 'k', ...response }, 'write')

  it('bypasses at lookup and refuses at write for each request-level rule', () => {
    const cases: Array<{
      name: string
      request: GatewayRequest
      guardrailBlocked?: boolean
      lookup: string
    }> = [
      { name: 'a non-completion action', request: routed({ action: 'embedding' }), lookup: 'the action is not a chat completion' },
      { name: 'tool definitions', request: routed({ parameters: { tools: [{ type: 'function' }] } }), lookup: 'the request carries tool definitions' },
      { name: 'a tool choice', request: routed({ parameters: { toolChoice: 'auto' } }), lookup: 'the request carries a tool choice' },
      { name: 'a positive temperature', request: routed({ parameters: { temperature: 0.2 } }), lookup: 'the sampling temperature is above zero' },
      { name: 'a guardrail', request: routed(), guardrailBlocked: true, lookup: 'a guardrail terminated the request' },
    ]
    for (const testCase of cases) {
      const guardrail = testCase.guardrailBlocked === true ? { guardrailBlocked: true } : {}
      expect(isCacheable(testCase.request, guardrail, 'lookup'), `${testCase.name}: lookup`).toBe(testCase.lookup)
      expect(writeReason(testCase.request, guardrail), `${testCase.name}: write`).toBeDefined()
    }
  })

  it('refuses at write for each response-level rule', () => {
    const cases: Array<{ name: string; request?: GatewayRequest; response: Parameters<typeof isCacheable>[1] }> = [
      { name: 'a disabled layer', response: { l1: { enabled: false } } },
      { name: 'streaming when forbidden', response: { l1: { enabled: true, streaming: false }, streamed: true } },
      { name: 'an overflow', response: { overflow: true } },
      { name: 'no normal finish', response: { chunks: [{ type: 'finish', reason: 'cancelled' }] } },
      { name: 'an oversized response', response: { l1: { enabled: true, maxEntryBytes: 10 }, bytes: 11 } },
      { name: 'an empty key', response: { key: '' } },
      { name: 'no route', request: request(), response: {} },
    ]
    for (const testCase of cases) {
      expect(writeReason(testCase.request ?? routed(), testCase.response), testCase.name).toBeDefined()
    }
  })

  it('accepts a plain, normally finished response at write', () => {
    expect(writeReason(routed())).toBeUndefined()
  })

  it('keeps every write-path reason string in the one predicate', () => {
    const policy = readFileSync(new URL('../../cache/src/policy.ts', import.meta.url), 'utf8')
    const response = readFileSync(new URL('../src/cache-response.ts', import.meta.url), 'utf8')
    for (const reason of [
      'L1 is disabled',
      'streaming is disabled',
      'the request is not cacheable',
      'the response did not finish normally',
      'the response is larger than the policy bound',
      'the response overflowed the collector',
      'no cache key was resolved',
    ]) {
      expect(policy).toContain(reason)
      expect(response).not.toContain(reason)
    }
  })
})

/**
 * A stable request half of the key, and no silent lookup.
 *
 * Two identical prompts under one credential and target must share a key even
 * when the request id, stream flag, metadata or a volatile parameter differs.
 * A store fault still looked the key up, so it records a miss rather than
 * leaving the handler nothing to count.
 */
describe('stable L1 lookup identity', () => {
  async function scopeOfRequest(requestId: string, store: CacheStore): Promise<{ runtime: GatewayRuntime; scope: RequestScope }> {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(cacheResponsePlugin({ store, l1: { enabled: true } }))
    await runtime.ready()
    return { runtime, scope: (await createRequestScope(ctx, { requestId, tenant: 'acme', principal })).scope }
  }

  it('hashes identical prompts to one key regardless of request id or volatile fields', () => {
    const base = routed({ messages: [{ role: 'user', content: 'same prompt' }], parameters: { maxTokens: 24 } })
    const volatile = routed({
      requestId: 'req-other',
      messages: [{ role: 'user', content: 'same prompt' }],
      stream: true,
      metadata: new Map([['traceId', 'trace-abc']]),
      parameters: { maxTokens: 24, timestamp: 1_700_000_000, requestId: 'req-other' } as never,
    })

    expect(canonicalRequestHash(stableCacheRequest(base))).toBe(canonicalRequestHash(stableCacheRequest(volatile)))
    expect(canonicalRequestHash(stableCacheRequest(base))).not.toBe(canonicalRequestHash(stableCacheRequest(
      routed({ messages: [{ role: 'user', content: 'a different prompt' }], parameters: { maxTokens: 24 } }),
    )))
  })

  it('hits the stored answer on the second identical prompt', async () => {
    const store = new MemoryCacheStore({ maxEntries: 10 })
    const first = request({ requestId: 'req-first', messages: [{ role: 'user', content: 'same prompt' }], parameters: { maxTokens: 24 }, route: { model: 'mock-chat', provider: 'mock' } })
    const second = request({ requestId: 'req-second', messages: [{ role: 'user', content: 'same prompt' }], stream: true, metadata: new Map([['traceId', 'trace-xyz']]), parameters: { maxTokens: 24, timestamp: 1_700_000_000 } as never, route: { model: 'mock-chat', provider: 'mock' } })

    const firstRun = await scopeOfRequest('req-first', store)
    await firstRun.runtime.run(firstRun.scope, first, ['route'])
    expect(cacheDecision(firstRun.scope)?.mode).toBe('miss')
    const firstKey = cacheDecision(firstRun.scope)?.key
    setResponseChunks(firstRun.scope, {
      chunks: [{ type: 'text-delta', index: 0, text: 'cached answer' }, { type: 'finish', reason: 'stop' }],
      streamed: false,
      bytes: 13,
      overflow: false,
    })
    await firstRun.runtime.run(firstRun.scope, first, ['complete'])

    const secondRun = await scopeOfRequest('req-second', store)
    const secondScope = secondRun.scope
    await secondRun.runtime.run(secondScope, second, ['route'])
    expect(cacheDecision(secondScope)?.mode).toBe('hit')
    expect(cacheDecision(secondScope)?.key).toBe(firstKey)
    expect(cacheDecision(secondScope)?.entry?.chunks).toEqual([
      { type: 'text-delta', index: 0, text: 'cached answer' },
      { type: 'finish', reason: 'stop' },
    ])
  })

  it('records a miss when the store throws, so the lookup is still countable', async () => {
    const store: CacheStore = {
      get: () => Promise.reject(new Error('socket gone')),
      async set(): Promise<void> { /* unused */ },
      async deleteNamespace(): Promise<number> { return 0 },
      stats() { return { hits: 0, misses: 0, stores: 0, evictions: 0, entries: 0, bytes: 0 } },
    }
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(cacheResponsePlugin({ store, l1: { enabled: true } }))
    await runtime.ready()
    const scope = (await createRequestScope(ctx, { requestId: 'req-fault', tenant: 'acme', principal })).scope
    // fail-open contains the fault, but the lookup decision must survive it.
    await runtime.run(scope, routed(), ['route'])
    expect(cacheDecision(scope)).toMatchObject({ mode: 'miss', reason: 'the L1 store failed' })
    expect(cacheDecision(scope)?.key.length).toBeGreaterThan(0)
  })
})
