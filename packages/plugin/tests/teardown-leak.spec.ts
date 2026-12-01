// SPDX-License-Identifier: Apache-2.0
/**
 * T-PLUG-03 — teardown and retention.
 *
 * The runtime owns every registration a plugin makes, so unloading a plugin
 * must unwind exactly what it made, and a request scope must release what it
 * minted. This suite looks for the two leaks an example test misses:
 *
 * 1. a registration that survives its plugin's disposer;
 * 2. process-level resources (timers, handles, listeners) that grow with the
 *    number of requests.
 *
 * It also pins the **span retention** behaviour. The runtime retains a bounded
 * window of phase spans for the console and the tests — 512 by default, set by
 * `maxRetainedSpans` and validated as a positive integer at construction. A
 * window that grew with the process lifetime would be a leak in a long-running
 * gateway, so older spans are trimmed as new ones arrive. The cursor APIs
 * (`phaseSpanCursor()` then `phaseSpansSince(cursor)`) exist for a caller that
 * needs one request's complete set, because an array index into a trimming
 * buffer is not stable.
 */

import { Context } from '@aifudogs/cordis'
import { describe, expect, it } from 'vitest'
import {
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
} from '@aifudogs/gateway-plugin'
import type { GatewayRequest, PhaseSpan } from '@aifudogs/gateway-plugin'

const principal = { tenant: 'acme', principalId: 'tester', roles: [] as const }

function request(requestId: string): GatewayRequest {
  return { requestId, model: 'mock-chat', messages: [], stream: false, metadata: new Map() }
}

/** A plugin with one route handler. */
function plugin(name: string) {
  return definePlugin({
    name,
    phase: 'route',
    apply(_ctx, hooks) {
      hooks.on('route', () => undefined)
    },
  })
}

/** A stable count of live Node resources — timers, handles, requests. */
function activeResources(): number {
  return process.getActiveResourcesInfo().length
}

describe('teardown does not leak', () => {
  it('unwinds every registration when a plugin is unloaded', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const dispose = runtime.use(plugin('temporary'))
    await runtime.ready()
    expect(runtime.plan('route')).toHaveLength(1)

    dispose()
    await runtime.ready()

    expect(runtime.plan('route')).toHaveLength(0)
    expect(runtime.inventory()).toHaveLength(0)
    expect(runtime.registeredPlugins).toHaveLength(0)
  })

  it('does not accumulate process resources across many request scopes', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(plugin('steady'))

    // Warm up, so a one-off timer in the framework is not counted.
    for (let index = 0; index < 25; index++) {
      const handle = await createRequestScope(ctx, { requestId: `warm-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`warm-${index}`))
      handle.dispose()
    }

    const before = activeResources()
    for (let index = 0; index < 300; index++) {
      const handle = await createRequestScope(ctx, { requestId: `req-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`req-${index}`))
      handle.dispose()
    }
    const after = activeResources()

    // A small allowance for the runtime's own bookkeeping; a per-request leak
    // would be in the hundreds.
    expect(after - before).toBeLessThanOrEqual(4)
  })

  it('does not retain one span per request for the life of the process', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(plugin('steady'))
    await runtime.ready()

    const runs = 700
    for (let index = 0; index < runs; index++) {
      const handle = await createRequestScope(ctx, { requestId: `span-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`span-${index}`))
      handle.dispose()
    }

    // The runtime exposes a span *sink* for production; the in-memory window is
    // bounded at the default cap of 512, so retention stops there instead of
    // growing with the request count.
    const spans = runtime.phaseSpans()
    expect(spans).toHaveLength(512)
    // The window holds the newest 512 of the 700 spans, so trimming started at
    // the 189th and the newest span is the newest request.
    expect(spans[0]?.seq).toBe(runs - 512 + 1)
    expect(spans.at(-1)?.seq).toBe(runs)
    expect(spans.at(-1)?.seq ?? 0).toBeGreaterThan(spans[0]?.seq ?? 0)
    // The window slid forward rather than stopping at the first 512: the newest
    // request is still retained.
    expect(spans.at(-1)?.requestId).toBe('span-699')
  })

  it('rejects a non-positive or non-integer maxRetainedSpans at construction', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      let thrown: unknown
      try {
        new GatewayRuntime(new Context(), {
          errorSink: createMemoryErrorSink(),
          maxRetainedSpans: bad,
        })
      } catch (error) {
        thrown = error
      }

      // Fail loudly instead of silently coercing to a usable cap.
      expect(thrown, `maxRetainedSpans: ${String(bad)}`).toBeInstanceOf(Error)
      expect((thrown as Error).message).toContain('maxRetainedSpans')
      expect((thrown as Error).message).toContain('positive integer')
    }
  })

  it('honours a configured span cap and still reports every span to the sink', async () => {
    const ctx = new Context()
    const seen: PhaseSpan[] = []
    const runtime = new GatewayRuntime(ctx, {
      errorSink: createMemoryErrorSink(),
      maxRetainedSpans: 3,
      spanSink: (span) => {
        seen.push(span)
      },
    })
    runtime.use(plugin('bounded'))
    await runtime.ready()

    for (let index = 0; index < 5; index++) {
      const handle = await createRequestScope(ctx, { requestId: `capped-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`capped-${index}`))
      handle.dispose()
    }

    const spans = runtime.phaseSpans()
    expect(spans).toHaveLength(3)
    // The window keeps the newest spans, in order.
    expect(spans.map(span => span.seq)).toEqual([3, 4, 5])
    // Trimming is a retention decision, never a reporting one.
    expect(seen.map(span => span.seq)).toEqual([1, 2, 3, 4, 5])
  })

  it('reports unavailable when a fail-closed auth plugin throws at span capacity', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(plugin('filler'))
    await runtime.ready()

    // Fill the window to its default cap. An index-based "spans recorded by
    // this request" check would be out of range from here on, because the next
    // record trims the oldest span instead of growing the array.
    const cap = 512
    for (let index = 0; index < cap; index++) {
      const handle = await createRequestScope(ctx, { requestId: `fill-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`fill-${index}`))
      handle.dispose()
    }
    expect(runtime.phaseSpans()).toHaveLength(cap)

    runtime.use(definePlugin({
      name: 'broken.idp',
      phase: 'auth',
      apply(_ctx, hooks) {
        hooks.on('auth', () => {
          throw new Error('the IdP is unreachable')
        })
      },
    }))
    await runtime.ready()

    const outcome = await runtime.admit({
      requestId: 'at-capacity',
      headers: {},
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })

    // The gateway could not decide, so the edge must answer 503 — never blame
    // the caller with a 401 just because the buffer was full.
    expect(outcome).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(runtime.phaseSpans()).toHaveLength(cap)
  })

  it('reports unauthenticated at span capacity when no auth plugin produced a principal', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    runtime.use(plugin('filler'))
    await runtime.ready()

    const cap = 512
    for (let index = 0; index < cap; index++) {
      const handle = await createRequestScope(ctx, { requestId: `anon-fill-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`anon-fill-${index}`))
      handle.dispose()
    }
    expect(runtime.phaseSpans()).toHaveLength(cap)

    // No auth plugin at all: nothing failed, but nobody produced a principal
    // either, so the edge must answer 401 — not the 503 of an outage.
    const outcome = await runtime.admit({
      requestId: 'anonymous',
      headers: {},
      clientAddress: '127.0.0.1',
      trusted: true,
      listener: 'data',
    })

    expect(outcome).toMatchObject({ ok: false, reason: 'unauthenticated' })
    expect(runtime.phaseSpans()).toHaveLength(cap)
  })

  it('returns the spans recorded after a cursor after the window has trimmed older spans', async () => {
    const ctx = new Context()
    const runtime = new GatewayRuntime(ctx, {
      errorSink: createMemoryErrorSink(),
      maxRetainedSpans: 3,
    })
    runtime.use(plugin('cursor'))
    await runtime.ready()

    // The first request, then the cursor the HTTP layer takes before a request.
    const first = await createRequestScope(ctx, { requestId: 'cursor-0', tenant: 'acme', principal })
    await runtime.run(first.scope, request('cursor-0'))
    first.dispose()
    const cursor = runtime.phaseSpanCursor()
    expect(cursor).toBe(1)

    for (let index = 1; index < 5; index++) {
      const handle = await createRequestScope(ctx, { requestId: `cursor-${index}`, tenant: 'acme', principal })
      await runtime.run(handle.scope, request(`cursor-${index}`))
      handle.dispose()
    }

    // Spans 1 and 2 have been trimmed, but the cursor is a sequence number, not
    // an index: everything it still retains and that came after it is returned.
    expect(runtime.phaseSpans().map(span => span.seq)).toEqual([3, 4, 5])
    expect(runtime.phaseSpansSince(cursor).map(span => span.seq)).toEqual([3, 4, 5])
    expect(runtime.phaseSpansSince(runtime.phaseSpanCursor())).toHaveLength(0)
  })
})
