// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin } from '@aifudogs/gateway-plugin'
import type { StreamChunk } from '@aifudogs/gateway-core'
import {
  Readiness,
  UpstreamProbes,
  createUpstreamProbes,
  defineGatewayServer,
  probeUpstream,
} from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import { firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity } from './helpers.ts'

/**
 * The opt-in local-runtime readiness probe (§3.5 "Health", §10 gap 14).
 *
 * Two properties matter more than the classification table: a probe that was
 * never configured is **absent** from `/readyz`, and a configured probe only
 * makes the instance unready when the operator marked that upstream
 * `required`. A loading local model is a fact to report, not a gateway fault.
 */

const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

/** A fetch that answers one status without a socket. */
function statusFetch(status: number, seen: string[] = []): typeof globalThis.fetch {
  return async (input) => {
    seen.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    return new Response('', { status })
  }
}

/** A fetch that never answers until the probe's own timeout aborts it. */
const hangingFetch: typeof globalThis.fetch = async (_input, init) => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => {
    reject(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
  })
})

describe('probeUpstream', () => {
  it('classifies 2xx as ready', async () => {
    const result = await probeUpstream({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' }, { fetch: statusFetch(200) })
    expect(result).toMatchObject({ id: 'omlx', state: 'ready', required: false, detail: 'http 200' })
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
    expect(result.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('classifies a 503 as loading — the runtime is alive but the model is not resident', async () => {
    const result = await probeUpstream({ id: 'llama', baseUrl: 'http://127.0.0.1:8080/v1' }, { fetch: statusFetch(503) })
    expect(result.state).toBe('loading')
    expect(result.detail).toContain('503')
  })

  it('classifies any other status as unreachable', async () => {
    const result = await probeUpstream({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' }, { fetch: statusFetch(404) })
    expect(result).toMatchObject({ state: 'unreachable', detail: 'http 404' })
  })

  it('classifies a transport failure as unreachable without throwing', async () => {
    const result = await probeUpstream({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' }, {
      fetch: async () => { throw new Error('ECONNREFUSED') },
    })
    expect(result).toMatchObject({ state: 'unreachable', detail: 'ECONNREFUSED' })
  })

  it('reports a timeout as unreachable with the timeout detail', async () => {
    const result = await probeUpstream({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' }, {
      fetch: hangingFetch,
      timeoutMs: 5,
    })
    expect(result.state).toBe('unreachable')
    expect(result.detail).toBe('timed out after 5ms')
  })

  it('resolves an absolute health path against the origin, a relative one against the base', async () => {
    const seen: string[] = []
    await probeUpstream({ id: 'a', baseUrl: 'http://127.0.0.1:8000/v1' }, { fetch: statusFetch(200, seen) })
    await probeUpstream(
      { id: 'b', baseUrl: 'http://127.0.0.1:8000/v1', healthPath: '/ready' },
      { fetch: statusFetch(200, seen) },
    )
    await probeUpstream(
      { id: 'c', baseUrl: 'http://127.0.0.1:8000/v1', healthPath: 'models' },
      { fetch: statusFetch(200, seen) },
    )
    expect(seen).toEqual([
      'http://127.0.0.1:8000/health',
      'http://127.0.0.1:8000/ready',
      'http://127.0.0.1:8000/v1/models',
    ])
  })

  it('reports skipped, never a fault, when the probe is disabled or has no base URL', async () => {
    const disabled = await probeUpstream(
      { id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1', enabled: false, required: true },
      { fetch: statusFetch(500) },
    )
    expect(disabled).toMatchObject({ state: 'skipped', required: true })
    const blank = await probeUpstream({ id: 'omlx', baseUrl: '  ' }, { fetch: statusFetch(500) })
    expect(blank.state).toBe('skipped')
  })

  it('sends the extra headers an operator configured', async () => {
    let headers: Headers | undefined
    await probeUpstream({ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1', headers: { 'x-probe': 'yes' } }, {
      fetch: async (_input, init) => {
        headers = new Headers(init?.headers)
        return new Response('', { status: 200 })
      },
    })
    expect(headers?.get('x-probe')).toBe('yes')
    expect(headers?.get('accept')).toBe('application/json')
  })
})

describe('UpstreamProbes', () => {
  it('probes every target concurrently and in configuration order', async () => {
    const order: string[] = []
    const probes = createUpstreamProbes(
      [
        { id: 'a', baseUrl: 'http://127.0.0.1:8001/v1' },
        { id: 'b', baseUrl: 'http://127.0.0.1:8002/v1' },
      ],
      {
        fetch: async (input) => {
          order.push(String(input))
          return new Response('', { status: 200 })
        },
      },
    )
    expect(probes.ids).toEqual(['a', 'b'])
    expect(probes.configured).toBe(true)
    const results = await probes.probe()
    expect(results.map(result => result.id)).toEqual(['a', 'b'])
    expect(order).toHaveLength(2)
  })

  it('honours a TTL so a fast poll does not hammer the local runtime', async () => {
    let calls = 0
    let now = 1_000
    const probes = new UpstreamProbes({
      targets: [{ id: 'a', baseUrl: 'http://127.0.0.1:8001/v1' }],
      ttlMs: 2_000,
      now: () => now,
      fetch: async () => {
        calls++
        return new Response('', { status: 200 })
      },
    })
    await probes.probe()
    await probes.probe()
    expect(calls).toBe(1)
    now += 2_000
    await probes.probe()
    expect(calls).toBe(2)
  })

  it('is an empty group when no target is configured', async () => {
    const probes = new UpstreamProbes({ targets: [] })
    expect(probes.configured).toBe(false)
    expect(await probes.probe()).toEqual([])
  })
})

describe('readiness with an upstream probe', () => {
  const targets = [{ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' }]

  it('omits the upstreams block when no probe is configured', async () => {
    const report = await new Readiness().report()
    expect(report).not.toHaveProperty('upstreams')
    expect(report.checks.map(check => check.name)).toEqual(['ramp', 'drain', 'state-store', 'policy-bundle'])
  })

  it('reports a loading upstream and stays ready when it is not required', async () => {
    const readiness = new Readiness({
      upstreams: new UpstreamProbes({ targets, fetch: statusFetch(503) }),
    })
    const report = await readiness.report()
    expect(report.ready).toBe(true)
    expect(report.upstreams).toMatchObject([{ id: 'omlx', state: 'loading', required: false }])
    expect(report.checks.find(check => check.name === 'upstreams')).toMatchObject({ ok: true })
  })

  it('makes readiness fail only when a required upstream is not serving', async () => {
    const loading = new Readiness({
      upstreams: new UpstreamProbes({
        targets: [{ ...targets[0]!, required: true }],
        fetch: statusFetch(503),
      }),
    })
    const loadingReport = await loading.report()
    expect(loadingReport.ready).toBe(false)
    expect(loadingReport.status).toBe('upstreams')
    expect(loadingReport.checks.at(-1)).toMatchObject({ name: 'upstreams', ok: false, detail: 'omlx loading' })

    const unreachable = new Readiness({
      upstreams: new UpstreamProbes({
        targets: [{ ...targets[0]!, required: true }],
        fetch: async () => { throw new Error('ECONNREFUSED') },
      }),
    })
    expect((await unreachable.report()).status).toBe('upstreams')
  })

  it('does not fail for a required upstream whose probe was skipped', async () => {
    const readiness = new Readiness({
      upstreams: new UpstreamProbes({
        targets: [{ ...targets[0]!, required: true, enabled: false }],
        fetch: statusFetch(500),
      }),
    })
    const report = await readiness.report()
    expect(report.ready).toBe(true)
    expect(report.upstreams).toMatchObject([{ id: 'omlx', state: 'skipped' }])
  })

  it('contains a probe that throws instead of failing readiness', async () => {
    const readiness = new Readiness({
      upstreams: { probe: async () => { throw new Error('the probe is broken') } },
    })
    const report = await readiness.report()
    expect(report.ready).toBe(true)
    // Nothing was measured, so nothing is claimed.
    expect(report).not.toHaveProperty('upstreams')
  })

  it('omits the block for a group with no target', async () => {
    const readiness = new Readiness({ upstreams: createUpstreamProbes([]) })
    const report = await readiness.report()
    expect(report).not.toHaveProperty('upstreams')
    expect(report.checks.map(check => check.name)).not.toContain('upstreams')
  })
})

describe('/readyz reports the opt-in upstream block', () => {
  const running: Array<{ dispose(): Promise<void> }> = []

  afterEach(async () => {
    while (running.length > 0) await running.pop()!.dispose()
  })

  async function start(
    plugins: (registry: ModelRegistry) => readonly GatewayPlugin[],
    targets: ReadonlyArray<{ id: string; baseUrl: string; required?: boolean }> = [
      { id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1' },
    ],
  ): Promise<string> {
    const ctx = new Context()
    const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await webFiber
    const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const registry = new ModelRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
    for (const plugin of plugins(registry)) runtime.use(plugin)
    const serverFiber = ctx.plugin(defineGatewayServer({
      runtime,
      registry,
      readiness: {
        upstreams: new UpstreamProbes({ targets, fetch: statusFetch(503) }),
      },
      dispatch: async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: 'stop' }
      },
    }))
    await serverFiber
    const port = webServer.port
    if (port === undefined) throw new Error('the readiness test server did not bind a port')
    running.push({
      dispose: async () => {
        await serverFiber.dispose()
        await webFiber.dispose()
      },
    })
    return `http://127.0.0.1:${port}`
  }

  it('answers 200 with the loading upstream, and 503 when the operator requires it', async () => {
    const base = await start(registry => firstPartyPlugins({ identity: [testIdentity()], registry }))
    const res = await fetch(`${base}/readyz`)
    expect(res.status).toBe(200)
    const body = await res.json() as {
      ready: boolean
      upstreams: Array<{ id: string; state: string }>
    }
    expect(body.ready).toBe(true)
    expect(body.upstreams).toMatchObject([{ id: 'omlx', state: 'loading' }])

    const requiredBase = await start(
      registry => firstPartyPlugins({ identity: [testIdentity()], registry }),
      [{ id: 'omlx', baseUrl: 'http://127.0.0.1:8000/v1', required: true }],
    )
    const requiredRes = await fetch(`${requiredBase}/readyz`)
    expect(requiredRes.status).toBe(503)
    const requiredBody = await requiredRes.json() as { ready: boolean; status: string }
    expect(requiredBody).toMatchObject({ ready: false, status: 'upstreams' })
  })

  it('has no upstreams block when no probe was configured', async () => {
    const base = await start(
      registry => firstPartyPlugins({ identity: [testIdentity()], registry }),
      [],
    )
    const body = await (await fetch(`${base}/readyz`)).json() as Record<string, unknown>
    expect(body).not.toHaveProperty('upstreams')
    expect(body).toMatchObject({ ready: true, status: 'ok' })
  })
})
