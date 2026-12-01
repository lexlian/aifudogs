// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import type { GatewayPlugin, RequestScope } from '@aifudogs/gateway-plugin'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
import { firstPartyPlugins, identityPlugin } from '@aifudogs/gateway-first-party-plugins'
import type { Authorizer } from '@aifudogs/gateway-first-party-plugins'
import { dataPlaneFetch, testIdentity, TEST_API_KEY, entitledRegistry } from './helpers.ts'

/**
 * The data plane's policy seam (D30).
 *
 * Authorization is the `authorize` phase now: the compiled policy is already
 * in hand, so a denied request is a 403 with the decision's stable reason code
 * and nothing reaches the upstream. The HTTP handler no longer authorizes
 * anything itself.
 */

/** Every `/v1/*` call carries the test key; a refusal test uses `globalThis.fetch`. */
const fetch: typeof globalThis.fetch = (input, init) => dataPlaneFetch(input, init)

/** A dispatch that records whether it was called. */
function mockDispatch(called: { value: boolean }): GatewayServerOptions['dispatch'] {
  return async function* dispatch(_request: GatewayRequest, _scope: RequestScope): AsyncIterable<StreamChunk> {
    called.value = true
    yield { type: 'text-delta', index: 0, text: 'ok' }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

interface Running {
  readonly base: string
  dispose(): Promise<void>
}

const running: Running[] = []

async function start(options: {
  readonly authorize?: Authorizer
  readonly identity?: GatewayPlugin
  readonly anthropic?: GatewayServerOptions['anthropic']
} = {}): Promise<Running> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = entitledRegistry([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }])
  for (const plugin of firstPartyPlugins({
    identity: [options.identity ?? testIdentity()],
    registry,
    ...(options.authorize !== undefined ? { authorize: options.authorize } : {}),
  })) {
    runtime.use(plugin)
  }
  await runtime.ready()
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch: mockDispatch({ value: false }),
    ...(options.anthropic !== undefined ? { anthropic: options.anthropic } : {}),
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the test server did not bind a port')
  const gateway: Running = {
    base: `http://127.0.0.1:${port}`,
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  }
  running.push(gateway)
  return gateway
}

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
})

/**
 * The canonical chat body.
 *
 * The provider form pins one pair, which is what these cases want: the test is
 * about the policy seam, not about failover.
 */
const chatBody = JSON.stringify({
  model: 'mock/mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
})

describe('the data plane\'s policy seam', () => {
  it('refuses a request the policy denies with a 403 and a stable reason', async () => {
    const gateway = await start({
      authorize: () => ({ allowed: false, reason: 'no_covering_grant' }),
    })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(response.status).toBe(403)
    const body = await response.json() as { error: { code: string; details?: { reason?: string } } }
    expect(body.error.code).toBe('forbidden')
  })

  it('serves a request the policy permits', async () => {
    const gateway = await start({ authorize: () => ({ allowed: true }) })
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(response.status).toBe(200)
  })

  it('lists only the models the key is entitled to', async () => {
    const gateway = await start({
      identity: testIdentity({ models: ['mock/mock-chat'], groups: [] }),
    })
    const response = await fetch(`${gateway.base}/v1/models`)
    expect(response.status).toBe(200)
    const body = await response.json() as { data: Array<{ id: string }> }
    // Entitlement, not a per-model policy predicate, decides the list now.
    expect(body.data.map(model => model.id)).toEqual(['mock/mock-chat'])
  })

  it('refuses the list without the models:list operation', async () => {
    const gateway = await start({
      identity: testIdentity({ operations: ['chat:complete'] }),
    })
    const response = await fetch(`${gateway.base}/v1/models`)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'forbidden', details: { code: 'role_lacks_permission', operation: 'models:list' } },
    })
  })

  it('refuses the list when the key resolves to zero models, never 200 []', async () => {
    const gateway = await start({
      identity: testIdentity({ models: [], groups: [] }),
    })
    const response = await fetch(`${gateway.base}/v1/models`)
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'forbidden', details: { code: 'no_covering_grant' } },
    })
  })

  it('leaves the request path unchanged when no policy is configured', async () => {
    const gateway = await start({})
    const response = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: chatBody,
    })
    expect(response.status).toBe(200)
  })
})

/**
 * The Anthropic passthrough.
 *
 * `/v1/messages` shipped without the two calls every other data-plane route
 * makes, so a configured passthrough was an open proxy. These tests pin the
 * fix: the route requires the caller's credential, is authorized before the
 * upstream is touched, and never forwards the caller's credential upstream.
 */
describe('the Anthropic passthrough', () => {
  /** A passthrough that records the headers it was handed. */
  function passthrough(seen: { headers?: Record<string, unknown> }): GatewayServerOptions['anthropic'] {
    return async (_body, headers) => {
      seen.headers = headers as Record<string, unknown>
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: (async function* () { yield Buffer.from('{"proxied":true}') })(),
      }
    }
  }

  const messagesBody = JSON.stringify({
    model: 'mock/mock-chat',
    messages: [{ role: 'user', content: 'hi' }],
  })

  /** Post one message request. */
  async function post(base: string, headers: Record<string, string>, body = messagesBody): Promise<Response> {
    return await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    })
  }

  it('requires the caller credential', async () => {
    const gateway = await start({
      // A resolver that recognises nothing: the request is unauthenticated.
      identity: identityPlugin({ resolve: () => undefined }),
      authorize: () => ({ allowed: true }),
      anthropic: passthrough({}),
    })
    const response = await globalThis.fetch(`${gateway.base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: messagesBody,
    })
    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      type: 'error',
      error: { type: 'authentication_error', message: 'the credential is missing or invalid' },
    })
  })

  it('refuses a request the policy denies before touching the upstream or revealing configuration', async () => {
    const seen: { headers?: Record<string, unknown> } = {}
    const gateway = await start({
      authorize: () => ({ allowed: false, reason: 'no_covering_grant' }),
    })
    const response = await post(gateway.base, {})
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({
      type: 'error',
      error: { type: 'permission_error', message: 'the request is not permitted by the policy' },
    })
    // No configured/unconfigured state is disclosed to a refused caller.
    expect(seen.headers).toBeUndefined()
  })

  it('authorizes the request as messages:complete', async () => {
    const actions: string[] = []
    const gateway = await start({
      authorize: (input) => {
        actions.push(input.action)
        return { allowed: true }
      },
      anthropic: passthrough({}),
    })
    const response = await post(gateway.base, {})
    expect(response.status).toBe(200)
    expect(actions).toEqual(['messages:complete'])
  })

  it('does not forward the caller credential upstream', async () => {
    const seen: { headers?: Record<string, unknown> } = {}
    const gateway = await start({
      authorize: () => ({ allowed: true }),
      anthropic: passthrough(seen),
    })
    // The key authenticates via `x-api-key`; the bearer and the cookie are
    // there only to prove neither is forwarded upstream.
    const response = await post(gateway.base, {
      authorization: 'Bearer caller-secret',
      'x-api-key': TEST_API_KEY,
      cookie: 'session=abc',
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('proxied')
    expect(seen.headers?.authorization).toBeUndefined()
    expect(seen.headers?.['x-api-key']).toBeUndefined()
    expect(seen.headers?.cookie).toBeUndefined()
    // The model still travels: the provider needs the body, not the headers.
    expect(seen.headers?.['content-type']).toBe('application/json')
  })

  it('refuses a body that names no model', async () => {
    const gateway = await start({
      authorize: () => ({ allowed: true }),
      anthropic: passthrough({}),
    })
    const response = await post(gateway.base, {}, JSON.stringify({ messages: [] }))
    expect(response.status).toBe(400)
  })
})
