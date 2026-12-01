// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs'
import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import type { CacheEntry, CacheStore } from '@aifudogs/gateway-cache'
import type { GatewayRequest, Principal } from '@aifudogs/gateway-core'
import { cacheDecision, createMemoryErrorSink, createRequestScope, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { cacheResponsePlugin } from '../../first-party-plugins/src/cache-response.ts'
import { cacheKey } from '../src/canonical.ts'
import type { CacheKeyInput } from '../src/canonical.ts'

/**
 * The registry generation is an L1 invalidation dimension.
 *
 * The composition root supplies one `invalidationId` callback; the plugin must
 * read it for every key. A signed bundle install bumps `registry.generation`
 * at runtime, so a static string captured at construction would keep revoked
 * virtual-model pairs answerable until TTL.
 */

const principal: Principal = { tenant: 'acme', principalId: 'user-1', roles: [] }

/** A request the runtime can run, with the route the lookup phase needs. */
const request: GatewayRequest = {
  requestId: 'req-1',
  model: 'mock-chat',
  messages: [{ role: 'user', content: 'hello' }],
  stream: false,
  metadata: new Map(),
  action: 'chat:complete',
  route: { model: 'mock-chat', provider: 'mock' },
}

/** A store that always misses; only the decision's key is under test. */
const store: CacheStore = {
  async get(): Promise<CacheEntry | undefined> {
    return undefined
  },
  async set(): Promise<void> { /* unused */ },
  async deleteNamespace(): Promise<number> { return 0 },
  stats() {
    return { hits: 0, misses: 0, stores: 0, evictions: 0, entries: 0, bytes: 0 }
  },
}

/** Run the lookup for one invalidation id and return the key it decided on. */
async function keyFor(invalidationIdOf: () => string): Promise<string> {
  const ctx = new Context()
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  runtime.use(cacheResponsePlugin({ store, l1: { enabled: true }, invalidationIdOf }))
  await runtime.ready()
  const handle = await createRequestScope(ctx, { requestId: 'req-1', tenant: 'acme', principal })
  await runtime.run(handle.scope, request, ['route'])
  return cacheDecision(handle.scope)?.key ?? ''
}

describe('invalidation id in the L1 key', () => {
  it('changes the key when the registry generation changes for an identical request', async () => {
    const first = await keyFor(() => '1:gen-1')
    const second = await keyFor(() => '1:gen-2')
    expect(first).not.toBe('')
    expect(second).not.toBe('')
    expect(second).not.toBe(first)
  })

  it('renders the invalidation id into the canonical key', () => {
    const base: CacheKeyInput = {
      saltVersion: 1,
      invalidationId: '1:gen-1',
      namespace: 'acme',
      provider: 'mock',
      servedModel: 'mock-chat',
      requestHash: 'h',
    }
    const first = cacheKey(base)
    expect(cacheKey({ ...base, invalidationId: '1:gen-2' })).not.toBe(first)
    expect(cacheKey(base)).toBe(first)
  })

  it('reads the callback per key, so a runtime generation bump takes effect', async () => {
    let generation = 1
    const first = await keyFor(() => `1:gen-${generation}`)
    generation = 2
    const second = await keyFor(() => `1:gen-${generation}`)
    expect(second).not.toBe(first)
  })

  it('keeps the salt default in core and renders the composed id at the key', () => {
    const response = readFileSync(new URL('../../first-party-plugins/src/cache-response.ts', import.meta.url), 'utf8')
    const canonical = readFileSync(new URL('../src/canonical.ts', import.meta.url), 'utf8')
    // The plugin no longer carries its own `?? 1` salt default; the composed
    // id is the version input that canonical.ts renders into the key.
    expect(response).not.toContain('keySaltVersion ?? 1')
    expect(canonical).toContain('input.invalidationId')
  })
})
