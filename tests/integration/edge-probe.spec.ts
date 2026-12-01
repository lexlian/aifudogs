import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { apiKeyIdentity, firstPartyPlugins } from '@aifudogs/gateway-first-party-plugins'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import type { GatewayServerOptions } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { StreamChunk } from '@aifudogs/gateway-core'

/**
 * The edge-chain streaming probe.
 *
 * A real hop between the client and the gateway is the only way to prove the
 * tokens arrive incrementally. The suite runs the same stream through two
 * proxies:
 *
 * - a streaming proxy that forwards bytes immediately (what the reference
 *   edge configuration configures);
 * - a buffering proxy that holds the whole response (the default failure).
 *
 * The probe tells them apart by an **ordering handshake**, never by a timing
 * threshold. On the streaming leg the producer withholds token N+1 until the
 * client has observed token N at the proxy; on the buffering leg the producer
 * releases the batch at once and the test asserts no frame reached the client
 * before that release. The only deadline is a generous deadlock guard — if a
 * proxy buffers when it should stream, the handshake stalls and the guard
 * fires, which is a failure, not the deciding evidence.
 */

/** The key the probe presents. */
const PROBE_KEY = 'sk-gw-edge-probe'

const servers: Array<Server | { dispose(): Promise<void> }> = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    if ('dispose' in server) await server.dispose()
    else await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

/** The number of tokens the producer emits. */
const CHUNKS = 10

/** The single deadline: a deadlock guard only, never the deciding assertion. */
const ACK_DEADLINE_MS = 3_000

/**
 * A producer/consumer handshake over the tokens observed at the proxy.
 *
 * The producer records when it emits each token and waits for the client to
 * acknowledge it before emitting the next one. The client records when each
 * token arrives. Both run in this process, so their clocks are comparable.
 */
interface Handshake {
  /** When the producer emitted token `index`. */
  readonly emittedAt: number[]
  /** When the client observed token `index` at the proxy. */
  readonly observedAt: number[]
  /** The producer waits here after emitting token `index`. */
  wait(index: number): Promise<void>
  /** The client reports observing token `index`. */
  observe(index: number, at: number): void
}

function createHandshake(): Handshake {
  const emittedAt: number[] = []
  const observedAt: number[] = []
  const waiters: Array<{ index: number; release: () => void; timer: ReturnType<typeof setTimeout> }> = []
  let observed = 0
  return {
    emittedAt,
    observedAt,
    async wait(index) {
      if (observed > index) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`token ${index} never reached the client at the proxy`)),
          ACK_DEADLINE_MS,
        )
        waiters.push({ index, release: () => { clearTimeout(timer); resolve() }, timer })
      })
    },
    observe(index, at) {
      observedAt[index] = at
      observed = index + 1
      for (let position = waiters.length - 1; position >= 0; position--) {
        const waiter = waiters[position]!
        if (waiter.index < observed) {
          waiters.splice(position, 1)
          waiter.release()
        }
      }
    },
  }
}

/** A dispatch that emits one token at a time, gated by the handshake. */
function handshakeDispatch(handshake: Handshake): GatewayServerOptions['dispatch'] {
  return async function* (): AsyncIterable<StreamChunk> {
    for (let index = 0; index < CHUNKS; index++) {
      handshake.emittedAt[index] = performance.now()
      yield { type: 'text-delta', index: 0, text: `token-${index} ` }
      await handshake.wait(index)
    }
    yield { type: 'finish', reason: 'stop' }
  }
}

/** A dispatch that releases every token at once, recording the release time. */
function batchDispatch(release: { at: number }): GatewayServerOptions['dispatch'] {
  return async function* (): AsyncIterable<StreamChunk> {
    for (let index = 0; index < CHUNKS; index++) {
      if (index === CHUNKS - 1) release.at = performance.now()
      yield { type: 'text-delta', index: 0, text: `token-${index} ` }
    }
    yield { type: 'finish', reason: 'stop' }
  }
}

/** Boot the gateway on an ephemeral port with the given dispatch. */
async function startGateway(dispatch: GatewayServerOptions['dispatch']): Promise<{ port: number }> {
  const ctx = new Context()
  const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await webFiber
  const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
  const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
  const registry = new ModelRegistry([], { providers: [{ id: 'mock', protocol: 'openai' }] })
  // The probe key's authority is its entitlement, so the fixture declares the
  // virtual model it is granted through (v3 §3.4).
  registry.applyBundle([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }], {
    providers: [{ id: 'mock', protocol: 'openai' }],
    virtualModels: [{ id: 'grp_all', models: [{ model: 'mock-chat' }] }],
  })
  for (const plugin of firstPartyPlugins({
    identity: [apiKeyIdentity({
      keys: [{ key: PROBE_KEY, tenant: 'acme', virtualModels: ['grp_all'], operations: ['chat:complete'] }],
    })],
    registry,
  })) {
    runtime.use(plugin)
  }
  await runtime.ready()
  const serverFiber = ctx.plugin(defineGatewayServer({
    runtime,
    registry,
    dispatch,
    heartbeatMs: 60_000,
  }))
  await serverFiber
  const port = webServer.port
  if (port === undefined) throw new Error('the gateway did not bind a port')
  servers.push({
    dispose: async () => {
      await serverFiber.dispose()
      await webFiber.dispose()
    },
  })
  return { port }
}

/** Start a proxy that either streams or buffers the upstream response. */
async function startProxy(upstreamPort: number, buffering: boolean): Promise<number> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: upstreamPort,
      path: req.url,
      method: req.method,
      headers: req.headers,
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers)
      if (!buffering) {
        response.pipe(res)
        return
      }
      const chunks: Buffer[] = []
      response.on('data', chunk => chunks.push(chunk as Buffer))
      response.on('end', () => res.end(Buffer.concat(chunks)))
    })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the proxy did not bind a port')
  return address.port
}

/** One observed data frame and when it arrived (absolute `performance.now()`). */
interface Arrival {
  readonly at: number
  readonly frame: string
}

/**
 * Drive a request through a port, timestamping every complete frame.
 *
 * @param port - the proxy to call.
 * @param onToken - invoked with the ordinal and arrival time of each token frame.
 */
async function probe(port: number, onToken?: (ordinal: number, at: number) => void): Promise<Arrival[]> {
  const body = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'go' }], stream: true })
  return new Promise<Arrival[]>((resolve, reject) => {
    const arrivals: Arrival[] = []
    let buffer = ''
    let tokens = 0
    // A deadlock guard for the whole exchange, not a deciding measurement.
    const timer = setTimeout(() => reject(new Error('the probe did not finish')), 5_000)
    const finish = (): void => { clearTimeout(timer); resolve(arrivals) }
    const fail = (error: Error): void => { clearTimeout(timer); reject(error) }
    const request = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        authorization: `Bearer ${PROBE_KEY}`,
      },
    }, (response) => {
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        buffer += chunk
        let boundary = buffer.indexOf('\n\n')
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const at = performance.now()
          arrivals.push({ at, frame })
          if (frame.startsWith('data: ') && frame !== 'data: [DONE]' && frame.includes('token-')) {
            onToken?.(tokens, at)
            tokens++
          }
          boundary = buffer.indexOf('\n\n')
        }
      })
      response.on('end', finish)
      response.on('error', fail)
    })
    request.on('error', fail)
    request.end(body)
  })
}

/** The token frames, excluding `[DONE]` and other non-content frames. */
function tokenFrames(arrivals: readonly Arrival[]): Arrival[] {
  return arrivals.filter(arrival => arrival.frame.startsWith('data: ') && arrival.frame.includes('token-'))
}

describe('the edge-chain streaming probe', () => {
  it('delivers every token before the next is produced through a streaming hop', async () => {
    const handshake = createHandshake()
    const gateway = await startGateway(handshakeDispatch(handshake))
    const proxy = await startProxy(gateway.port, false)
    await probe(proxy, (ordinal, at) => handshake.observe(ordinal, at))

    // The producer emitted every token only after the client saw the previous
    // one at the proxy. A buffering hop would have stalled the handshake until
    // the deadlock guard fired, so this ordering is the deciding assertion.
    expect(handshake.emittedAt).toHaveLength(CHUNKS)
    expect(handshake.observedAt).toHaveLength(CHUNKS)
    for (let index = 0; index + 1 < CHUNKS; index++) {
      // The ack of token `index` precedes the emission of token `index + 1`.
      expect(handshake.observedAt[index]!).toBeLessThanOrEqual(handshake.emittedAt[index + 1]!)
    }
  }, 20_000)

  it('withholds every token until the upstream releases the batch through a buffering hop', async () => {
    const release = { at: 0 }
    const gateway = await startGateway(batchDispatch(release))
    const proxy = await startProxy(gateway.port, true)
    const frames = tokenFrames(await probe(proxy))
    expect(frames).toHaveLength(CHUNKS)
    // The producer released the whole batch at once. No frame reached the
    // client before that release — a streaming hop would have delivered the
    // first token well before the batch was complete.
    expect(release.at).toBeGreaterThan(0)
    expect(frames[0]!.at).toBeGreaterThanOrEqual(release.at)
  }, 20_000)
})
