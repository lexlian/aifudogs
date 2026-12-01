// SPDX-License-Identifier: Apache-2.0
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdminRoutes } from '../src/routes/admin.ts'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { defineGatewayServer, GatewayMetrics } from '@aifudogs/gateway-http'
import type { StreamChunk } from '@aifudogs/gateway-core'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity, entitledRegistry } from './helpers.ts'

/** The console and its admin API. */

const running: Array<{ dispose(): Promise<void> }> = []

/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

async function start(options: { readonly metrics?: GatewayMetrics; readonly cacheReads?: readonly number[] } = {}): Promise<string> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  const metrics = options.metrics
  let dispatched = 0
  for (const plugin of firstPartyPlugins({
    identity: [testIdentity()],
    registry,
    ...(metrics === undefined ? {} : {
      guardrail: { onDecision: decision => metrics.decided(decision) },
      toolCalls: { onDecision: decision => metrics.decided(decision) },
    }),
  })) runtime.use(plugin)
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    console: { key: 'admin-secret' },
    ...(metrics !== undefined ? { metrics } : {}),
    dispatch: async function* (): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'ok' }
      // A provider cache read, when the test asks for one: the L0 panel counts
      // calls, so one usage block is one observation. The list is per call, in
      // order — a warm call followed by a cold one is what the ratio needs.
      const read = options.cacheReads?.[dispatched++]
      if (read !== undefined) {
        yield {
          type: 'usage',
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, ...(read > 0 ? { cacheReadTokens: read } : {}) },
        }
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the console server did not bind a port')
  running.push({
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  })
  return `http://127.0.0.1:${port}`
}

describe('the console admin API', () => {
  it('requires the admin key and reports real telemetry with empty states', async () => {
    const base = await start()
    expect((await fetch(`${base}/admin/api/status`)).status).toBe(401)

    const response = await fetch(`${base}/admin/api/status`, {
      headers: { authorization: 'Bearer admin-secret' },
    })
    expect(response.status).toBe(200)
    const snapshot = await response.json() as Record<string, unknown>
    expect(snapshot.controlPlane).toMatchObject({ mode: 'standalone' })
    expect(snapshot.fleet).toMatchObject({ instances: 1, ready: true })
    // Nothing was verified in this process, so the snapshot must not claim it was.
    expect(snapshot.audit).toMatchObject({ rows: 0, verified: null })
    // Real configuration/runtime facts are present; telemetry the gateway does
    // not collect yet is explicitly null (the empty state), never fabricated.
    expect(snapshot.providers).toEqual([{
      name: 'mock-chat', provider: 'mock', region: null, reachable: null, p50Ms: null, errorRate: null,
    }])
    expect(snapshot.policy).toMatchObject({ activeVersion: 'gen-0', signed: false })
    // E1 closed: the shipped set registers plugins, so the panel is telemetry
    // rather than a permanently empty array.
    expect(snapshot.plugins).toMatchObject({ degraded: false })
    expect((snapshot.plugins as { inventory: readonly string[] }).inventory)
      .toEqual(expect.arrayContaining(['identity.api-key', 'cache.lookup', 'route.registry']))
    expect((snapshot.plugins as { active: number }).active).toBeGreaterThan(0)
    // With no guardrail decision observed yet, the panel gets an
    // explicit "not measured" (`null`), never a fabricated zero.
    expect(snapshot.guardrails).toMatchObject({ decided: null, blocked: null, degraded: null, terminated: 0 })
    expect(snapshot.spend).toBeNull()
    // No provider call has been observed, so the L0 ratio is absent
    // (`null`), not a measured 0% the operator would act on.
    expect(snapshot.cache).toMatchObject({ L0: { hits: 0, misses: 0, hitRatio: null, inputTokens: 0, cachedTokens: 0 } })
  })

  it('counts L0 hits per provider call, not per token', async () => {
    // One call the provider reports a cache read for, then one it does not: the
    // ratio is 1/2. Counting tokens instead would report 10/20 — the same ratio
    // here, so the counts themselves are the assertion.
    const base = await start({ cacheReads: [10, 0] })
    const ask = async (content: string): Promise<void> => {
      const response = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content }] }),
      })
      expect(response.status).toBe(200)
      await response.text()
    }
    await ask('warm')
    const response = await fetch(`${base}/admin/api/status`, { headers: { authorization: 'Bearer admin-secret' } })
    const warm = await response.json() as {
      cache: { L0: { hits: number; misses: number; hitRatio: number; status: string; inputTokens: number; cachedTokens: number } }
    }
    expect(warm.cache.L0).toEqual({ hits: 1, misses: 0, hitRatio: 1, status: 'observed', inputTokens: 10, cachedTokens: 10 })

    // The second call is a different prompt, so the provider reports no read.
    await ask('cold')
    const after = await fetch(`${base}/admin/api/status`, { headers: { authorization: 'Bearer admin-secret' } })
    const snapshot = await after.json() as typeof warm
    expect(snapshot.cache.L0).toEqual({ hits: 1, misses: 1, hitRatio: 0.5, status: 'observed', inputTokens: 20, cachedTokens: 10 })
  })

  it('reports a real guardrail decision count once a request has been guarded', async () => {
    const base = await start({ metrics: new GatewayMetrics() })
    const chat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hello' }] }),
    })
    expect(chat.status).toBe(200)
    const response = await fetch(`${base}/admin/api/status`, { headers: { authorization: 'Bearer admin-secret' } })
    const snapshot = await response.json() as {
      guardrails: { decided: number | null; bySurface: Record<string, number> }
    }
    expect(snapshot.guardrails.decided).toBeGreaterThan(0)
    expect(snapshot.guardrails.bySurface).toHaveProperty('egressGuard')
  })

  it('counts every data-plane route and every caught failure', async () => {
    const base = await start()
    const status = async (): Promise<{ usage: { records: number; requests: number; failures: number } }> => {
      const response = await fetch(`${base}/admin/api/status`, { headers: { authorization: 'Bearer admin-secret' } })
      return response.json() as Promise<{ usage: { records: number; requests: number; failures: number } }>
    }

    // /v1/models now counts a request; a 404 thrown by the retrieve route is a
    // failure the admission wrapper catches.
    const list = await fetch(`${base}/v1/models`)
    expect(list.status).toBe(200)
    await list.text()
    const missing = await fetch(`${base}/v1/models/nope`)
    expect(missing.status).toBe(404)
    await missing.text()

    // A refused passthrough is now visible in `failures`; the 501 "not
    // configured" answer is a served response, not a caught failure.
    const badMessages = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(badMessages.status).toBe(400)
    await badMessages.text()
    const unconfigured = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [] }),
    })
    expect(unconfigured.status).toBe(501)
    await unconfigured.text()

    const badChat = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    })
    expect(badChat.status).toBe(400)
    await badChat.text()

    await expect(status()).resolves.toMatchObject({ usage: { records: 0, requests: 5, failures: 3 } })
  })

  it('streams a live snapshot over SSE with the key in the query string', async () => {
    const base = await start()
    const controller = new AbortController()
    const response = await fetch(`${base}/admin/api/events?key=admin-secret`, { signal: controller.signal })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    const reader = response.body!.getReader()
    const first = await reader.read()
    controller.abort()
    await reader.cancel().catch(() => {})
    const text = new TextDecoder().decode(first.value)
    expect(text.startsWith('data: ')).toBe(true)
    expect(JSON.parse(text.slice(6))).toHaveProperty('fleet')
  })

  it('projects the gateway bundle report into controlPlane and policy without churning panels', async () => {
    const admin = createAdminRoutes({
      readiness: {
        report: async () => ({ ready: true, status: 'ok', checks: [] }),
        isDraining: false,
      } as never,
      inFlightGate: { inFlight: 0 } as never,
      metrics: { guardrailSnapshot: () => null } as never,
      registry: { generation: 'gen-0', all: [] } as never,
      runtime: { ordering: () => [], inventory: () => [], pluginFailureCount: 0 } as never,
      instanceStartedAt: Date.now(),
      admission: { requests: 0, failures: 0 } as never,
      usage: {
        records: 0,
        guardrailTerminations: 0,
        l0Hits: 0,
        l0Misses: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
      } as never,
      bundleStatus: () => ({
        appliedVersion: 42,
        pendingSections: ['deploymentConfig'],
        degradations: [],
        sectionErrors: { budget: 'budget store down', priceCatalog: 'feed unreachable' },
        deployEnv: 'prod',
      }),
    })
    const req = { method: 'GET', url: '/admin/api/status', headers: {} } as IncomingMessage
    let body = ''
    const res = {
      writeHead: () => {},
      end: (chunk?: string) => { body = chunk ?? '' },
    } as unknown as ServerResponse
    await admin.status(req, res)
    const snapshot = JSON.parse(body) as Record<string, Record<string, unknown>>
    expect(snapshot.controlPlane.gatewayConfigBundle).toEqual({
      appliedVersion: 42,
      pendingSections: ['deploymentConfig'],
      degradations: [],
      sectionErrors: { budget: 'budget store down', priceCatalog: 'feed unreachable' },
      deployEnv: 'prod',
    })
    expect(snapshot.policy.activeVersion).toBe(42)
    expect(Object.keys(snapshot).sort()).toEqual([
      'audit', 'cache', 'controlPlane', 'fleet', 'guardrails',
      'plugins', 'policy', 'providers', 'spend', 'usage',
    ])
  })
})
