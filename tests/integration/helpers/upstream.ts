// SPDX-License-Identifier: Apache-2.0
/**
 * Fake OpenAI-compatible upstreams for the integration suites.
 *
 * A fake provider is a real HTTP listener, not a mocked dispatch: the gateway
 * resolves an address, dials the provider's `baseUrl`, and the suite counts the
 * requests each provider actually received. That count is what proves an
 * ordering property — an implementation that silently failed over would move
 * a different counter, not just change a response.
 *
 * The health path is separate from the chat count on purpose: a provider whose
 * probe reports `503` is skipped by the route selector, and the assertion is
 * that its **chat** counter did not move.
 */

import { createServer } from 'node:http'
import type { Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/** The provider usage block the fake reports by default. */
export interface FakeUsage {
  readonly prompt_tokens: number
  readonly completion_tokens: number
  readonly total_tokens: number
}

/** One received chat request. */
export interface FakeUpstreamCall {
  /** The parsed request body, when it was JSON. */
  readonly body: unknown
  /** The bearer the gateway sent, when it sent one. */
  readonly authorization: string | undefined
  /** The 0-based position among this provider's chat calls. */
  readonly index: number
}

/** How a fake provider answers one chat request. */
export type FakeUpstreamReply = (call: FakeUpstreamCall, response: ServerResponse) => void | Promise<void>

/** The options a fake provider is built with. */
export interface FakeUpstreamOptions {
  /** The provider id the registry target names. */
  readonly id: string
  /** The status the `GET /health` probe answers; defaults to `200`. */
  readonly healthStatus?: number
  /** The chat reply; defaults to a complete SSE response. */
  readonly reply?: FakeUpstreamReply
}

/** A running fake provider. */
export interface FakeUpstream {
  /** The provider id. */
  readonly id: string
  /** The endpoint a registry provider's `baseUrl` names. */
  readonly baseUrl: string
  /** How many chat requests this provider has received. */
  readonly requests: number
  /** Every received chat request, in order. */
  readonly calls: readonly FakeUpstreamCall[]
  /** Replace the reply used for subsequent chat requests. */
  setReply(reply: FakeUpstreamReply): void
  /** Stop the listener. */
  close(): Promise<void>
}

/**
 * Write one OpenAI streaming completion.
 *
 * The usage frame is what the ledger bills (AP3), so a suite that asserts a
 * priced row controls these numbers rather than estimating them.
 * @param response - the provider's response.
 * @param text - the assistant text.
 * @param usage - the provider-reported usage.
 */
export function writeCompletion(
  response: ServerResponse,
  text = 'ok',
  usage: FakeUsage = { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 },
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content: text } }],
  })}\n\n`)
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    choices: [],
    usage,
  })}\n\n`)
  response.end('data: [DONE]\n\n')
}

/**
 * Answer a chat request with a non-2xx status.
 * @param response - the provider's response.
 * @param status - the HTTP status.
 * @param body - the JSON body; a generic provider error by default.
 */
export function writeStatus(response: ServerResponse, status: number, body: unknown = { error: { message: 'upstream failed' } }): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

/**
 * Emit one chunk, wait for the consumer's acknowledgement, then drop the
 * connection.
 *
 * This is the handshake the streaming property needs: a buffering gateway
 * cannot deliver the first chunk until the provider ends, so the acknowledgement
 * never arrives and the provider never fails. The test fails by deadlock, not
 * by a timing tolerance.
 * @param response - the provider's response.
 * @param acknowledged - resolves once the client has read the first chunk.
 * @param text - the first chunk's text.
 */
export async function writeFirstChunkThenFail(
  response: ServerResponse,
  acknowledged: Promise<void>,
  text = 'partial',
): Promise<void> {
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  response.write(`data: ${JSON.stringify({
    id: 'chatcmpl-fake',
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content: text } }],
  })}\n\n`)
  response.flushHeaders()
  await acknowledged
  response.destroy()
}

/**
 * Start one fake provider.
 *
 * `/health` answers the configured probe status; `/v1/chat/completions` counts
 * the call and runs the reply. Anything else is `404`.
 * @param options - the provider id, probe status and chat reply.
 * @returns the running provider.
 */
export async function startFakeUpstream(options: FakeUpstreamOptions): Promise<FakeUpstream> {
  let reply: FakeUpstreamReply = options.reply ?? ((_call, response) => writeCompletion(response))
  const calls: FakeUpstreamCall[] = []
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (url.pathname === '/health') {
      const status = options.healthStatus ?? 200
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status }))
      return
    }
    if (request.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      let body: unknown
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = undefined
      }
      const call: FakeUpstreamCall = {
        body,
        authorization: request.headers.authorization,
        index: calls.length,
      }
      calls.push(call)
      Promise.resolve(reply(call, response)).catch(() => {
        if (!response.writableEnded) response.destroy()
      })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    id: options.id,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get requests() {
      return calls.length
    },
    get calls() {
      return calls
    },
    setReply(next: FakeUpstreamReply) {
      reply = next
    },
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve())
    }),
  }
}
