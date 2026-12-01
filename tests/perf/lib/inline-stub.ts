// SPDX-License-Identifier: Apache-2.0
/**
 * Zero-dependency inline mock upstream for the perf traffic utility.
 *
 * A small in-process Node HTTP server that speaks just enough OpenAI chat
 * completions for the functional tier: stream and non-stream answers, a basic
 * tool call, usage counters, and a deliberately broken SSE mode a
 * hostile-boundary consumer can reject deterministically. It is the honest
 * fallback when the native `llmsim` binding cannot start (AP8: degrade
 * visibly, never silently).
 *
 * No external tokenizer, no console output, no dependencies beyond `node:*`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  UpstreamFactory,
  UpstreamHandle,
  UpstreamStartOptions,
  UpstreamStats,
} from './types.ts'

const VERSION = 'inline-0.1'
const UPSTREAM_MODEL = 'gpt-4o-mini'
const TOOL_CALL_ID = 'call_inline_1'
const CREATED = 0
const DATA_PREFIX = 'data: '
const WARNING_HEADER = 'x-gateway-budget-warning'
/** Deterministic tag id the stub names in its simulated budget signals. */
const BUDGET_TAG_ID = 'bt-1'
const BUDGET_TAG_SCOPE = `budget-tag/${BUDGET_TAG_ID}`
const RPM_SCOPE = `RPM ${BUDGET_TAG_SCOPE}`

/** A JSON object with unknown values — the parsed request body. */
type JsonObject = Record<string, unknown>

interface ToolCall {
  readonly name: string
  readonly arguments: string
}

interface Usage {
  readonly prompt_tokens: number
  readonly completion_tokens: number
  readonly total_tokens: number
}

interface Completion {
  readonly id: string
  readonly created: number
  readonly model: string
  readonly content: string
  readonly tool: ToolCall | null
  readonly usage: Usage
}

interface Counters {
  requests: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  errors: number
}

/** Per-server state for the opt-in budget signals and error mix. */
interface SignalState {
  /** 1-based chat call count, advanced before any signal decision. */
  chatCalls: number
  /** UTC `YYYY-MM-DD` used as the window start in warning/refusal details. */
  readonly window: string
}

function asObject(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null
}

/** Deterministic whitespace-split token estimate — no tokenizer dependency. */
export function estimateTokens(text: string): number {
  const trimmed = text.trim()
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length
}

function extractPrompt(body: JsonObject): string {
  const messages = Array.isArray(body.messages) ? body.messages : []
  const parts: string[] = []
  for (const message of messages) {
    const msg = asObject(message)
    if (msg === null) continue
    const content = msg.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const piece = asObject(part)
        if (piece !== null && typeof piece.text === 'string') parts.push(piece.text)
      }
    }
  }
  return parts.join(' ')
}

function firstToolName(tools: unknown[]): string | undefined {
  for (const tool of tools) {
    const obj = asObject(tool)
    if (obj === null) continue
    const fn = asObject(obj.function)
    if (fn !== null && typeof fn.name === 'string') return fn.name
  }
  return undefined
}

/** Emit a tool call when the request demands one (`required` or a named function). */
function detectTool(body: JsonObject): ToolCall | null {
  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.length === 0) return null
  const choice = body.tool_choice
  let name: string | undefined
  if (choice === 'required') {
    name = firstToolName(tools)
  } else {
    const choiceObject = asObject(choice)
    if (choiceObject !== null && choiceObject.type === 'function') {
      const fn = asObject(choiceObject.function)
      if (fn !== null && typeof fn.name === 'string') name = fn.name
    }
  }
  return name === undefined ? null : { name, arguments: JSON.stringify({ q: 'inline' }) }
}

function deterministicReply(prompt: string): string {
  const trimmed = prompt.trim()
  const words = trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length
  return `inline stub received ${words} prompt words and replies deterministically.`
}

function sseFrame(payload: unknown): string {
  return `${DATA_PREFIX}${JSON.stringify(payload)}\n\n`
}

/** Response headers the caller wants merged into the normal 200 responses. */
type ExtraHeaders = Record<string, string | string[]>

/**
 * Build `count` warning entries in the gateway's exact wire format.
 * Ids and remaining values are deterministic; `window` is the server's UTC day.
 */
function warningEntries(count: number, window: string): string[] {
  if (count <= 0) return []
  const entries: string[] = []
  for (let index = 0; index < count; index++) {
    const remaining = Math.max(0, 900 - index)
    entries.push(`scope=budget-tag/bt-${index + 1}; remaining=${remaining}; window=${window}`)
  }
  return entries
}

/** The structured 402/429 envelope a budget refusal carries on the wire. */
function refusalBody(
  refusal: 'budget_exceeded' | 'rate_limited',
  window: string,
): { readonly status: number; readonly body: JsonObject } {
  if (refusal === 'rate_limited') {
    return {
      status: 429,
      body: {
        type: 'error',
        error: {
          code: 'rate_limited',
          message: `the rate limit "${RPM_SCOPE}" has no headroom for this minute`,
          details: {
            scope: RPM_SCOPE,
            targetKind: 'budget_tag',
            targetId: BUDGET_TAG_ID,
            window: 'minute',
            windowStart: window,
            limit: 1,
            used: 1,
            requested: 1,
          },
        },
      },
    }
  }
  return {
    status: 402,
    body: {
      type: 'error',
      error: {
        code: 'budget_exceeded',
        message: `the budget tag "${BUDGET_TAG_ID}" has no headroom for daily`,
        details: {
          targetKind: 'budget_tag',
          targetId: BUDGET_TAG_ID,
          window: 'daily',
          windowStart: window,
          scope: BUDGET_TAG_SCOPE,
          limit: 1_000,
          used: 1_000,
          requested: 1,
        },
      },
    },
  }
}

/**
 * Deterministic injection schedule for `errorRates`: a rate of 0 never fires,
 * 1 always fires, and 0 < r < 1 fires on every `1/r`-th call. Keeps the inline
 * stub's error mix reproducible from the call index alone.
 */
function shouldInject(rate: number | undefined, chatCalls: number, salt: number): boolean {
  if (rate === undefined || !Number.isFinite(rate) || rate <= 0) return false
  if (rate >= 1) return true
  const every = Math.max(2, Math.round(1 / rate))
  return (chatCalls + salt) % every === 0
}

function chunkOf(
  completion: Completion,
  delta: Record<string, unknown>,
  finish: string | null = null,
): string {
  return sseFrame({
    id: completion.id,
    object: 'chat.completion.chunk',
    created: completion.created,
    model: completion.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })
}

function emitStream(
  response: ServerResponse,
  completion: Completion,
  extraHeaders: ExtraHeaders = {},
): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...extraHeaders,
  })

  if (completion.tool !== null) {
    const args = completion.tool.arguments
    const splitAt = Math.min(1, args.length)
    response.write(chunkOf(completion, {
      role: 'assistant',
      content: null,
      tool_calls: [{
        index: 0,
        id: TOOL_CALL_ID,
        type: 'function',
        function: { name: completion.tool.name, arguments: args.slice(0, splitAt) },
      }],
    }))
    response.write(chunkOf(completion, {
      tool_calls: [{ index: 0, function: { arguments: args.slice(splitAt) } }],
    }))
  } else {
    response.write(chunkOf(completion, { role: 'assistant', content: '' }))
    for (const word of completion.content.split(/\s+/)) {
      if (word.length > 0) response.write(chunkOf(completion, { content: `${word} ` }))
    }
  }

  // Usage precedes the terminal frame so a consumer that stops at
  // `finish_reason` still sees the authoritative token counts.
  response.write(sseFrame({
    id: completion.id,
    object: 'chat.completion.chunk',
    created: completion.created,
    model: completion.model,
    choices: [],
    usage: completion.usage,
  }))
  response.write(chunkOf(completion, {}, completion.tool === null ? 'stop' : 'tool_calls'))
  response.write(`${DATA_PREFIX}[DONE]\n\n`)
  response.end()
}

function emitJson(
  response: ServerResponse,
  completion: Completion,
  extraHeaders: ExtraHeaders = {},
): void {
  const message = completion.tool === null
    ? { role: 'assistant', content: completion.content }
    : {
        role: 'assistant',
        content: '',
        tool_calls: [{
          id: TOOL_CALL_ID,
          type: 'function',
          function: { name: completion.tool.name, arguments: completion.tool.arguments },
        }],
      }
  response.writeHead(200, { 'content-type': 'application/json', ...extraHeaders })
  response.end(JSON.stringify({
    id: completion.id,
    object: 'chat.completion',
    created: completion.created,
    model: completion.model,
    choices: [{
      index: 0,
      message,
      finish_reason: completion.tool === null ? 'stop' : 'tool_calls',
    }],
    usage: completion.usage,
  }))
}

/** Emit a simulated gateway budget refusal, carrying any warning header too. */
function emitBudgetRefusal(
  response: ServerResponse,
  refusal: 'budget_exceeded' | 'rate_limited',
  window: string,
  extraHeaders: ExtraHeaders,
): void {
  const emitted = refusalBody(refusal, window)
  response.writeHead(emitted.status, { 'content-type': 'application/json', ...extraHeaders })
  response.end(JSON.stringify(emitted.body))
}

/** Emit an upstream-style injected error (distinct from a budget refusal). */
function emitInjectedError(
  response: ServerResponse,
  status: number,
  type: string,
  message: string,
  counters: Counters,
): void {
  counters.errors++
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { type, message } }))
}

/**
 * Deliberately broken SSE: a truncated JSON frame, a line with no `data:`
 * prefix, and an early close with no `[DONE]`. Bounded and non-hanging.
 */
function emitMalformed(response: ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  const whole = JSON.stringify({
    id: 'chatcmpl-inline-malformed',
    object: 'chat.completion.chunk',
    created: CREATED,
    choices: [{ index: 0, delta: { content: 'this frame is intentionally truncated' } }],
  })
  response.write(`${DATA_PREFIX}${whole.slice(0, Math.floor(whole.length / 2))}\n\n`)
  response.write('event: nonsense\nthis line has no data prefix\n\n')
  response.end()
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })
}

async function handleChat(
  request: IncomingMessage,
  response: ServerResponse,
  options: UpstreamStartOptions,
  counters: Counters,
  state: SignalState,
): Promise<void> {
  let body: JsonObject
  try {
    const parsed: unknown = JSON.parse(await readBody(request))
    const object = asObject(parsed)
    if (object === null) throw new Error('body is not a JSON object')
    body = object
  } catch {
    counters.errors++
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'invalid JSON body' } }))
    return
  }

  if (options.malformed === true) {
    counters.errors++
    emitMalformed(response)
    return
  }

  state.chatCalls++
  const signals = options.budgetSignals
  const active = signals !== undefined && state.chatCalls > (signals.afterCalls ?? 0)
  const warnings = active ? Math.max(0, signals?.warnings ?? 0) : 0
  const extraHeaders: ExtraHeaders = warnings > 0
    ? { [WARNING_HEADER]: warningEntries(warnings, state.window) }
    : {}

  // A budget refusal is a gateway-level signal, not an upstream failure, so it
  // does not advance the upstream error counter. It takes precedence over the
  // error mix once active — the gateway's budget phase runs before the provider.
  if (active && signals?.refusal !== undefined) {
    emitBudgetRefusal(response, signals.refusal, state.window, extraHeaders)
    return
  }

  // errorRates is the opt-in upstream error mix, honored deterministically.
  const rates = options.errorRates
  if (shouldInject(rates?.rateLimit, state.chatCalls, 0)) {
    emitInjectedError(response, 429, 'rate_limit_error', 'upstream rate limit (injected)', counters)
    return
  }
  if (shouldInject(rates?.serverError, state.chatCalls, 1)) {
    emitInjectedError(response, 500, 'server_error', 'upstream server error (injected)', counters)
    return
  }
  if (shouldInject(rates?.timeout, state.chatCalls, 2)) {
    emitInjectedError(response, 504, 'timeout_error', 'upstream timeout (injected)', counters)
    return
  }

  const prompt = extractPrompt(body)
  const tool = detectTool(body)
  const content = tool === null ? deterministicReply(prompt) : ''
  const promptTokens = estimateTokens(prompt)
  const completionTokens = tool === null
    ? estimateTokens(content)
    : estimateTokens(tool.name) + estimateTokens(tool.arguments)
  const usage: Usage = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
  counters.promptTokens += promptTokens
  counters.completionTokens += completionTokens
  counters.totalTokens += usage.total_tokens

  const completion: Completion = {
    id: 'chatcmpl-inline',
    created: CREATED,
    model: typeof body.model === 'string' ? body.model : UPSTREAM_MODEL,
    content,
    tool,
    usage,
  }
  if (body.stream === true) emitStream(response, completion, extraHeaders)
  else emitJson(response, completion, extraHeaders)
}

async function route(
  request: IncomingMessage,
  response: ServerResponse,
  options: UpstreamStartOptions,
  counters: Counters,
  state: SignalState,
): Promise<void> {
  counters.requests++
  const path = (request.url ?? '/').split('?')[0]

  if (request.method === 'GET' && path === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ status: 'ok' }))
    return
  }
  if (request.method === 'GET' && path === '/openai/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      object: 'list',
      data: [{ id: UPSTREAM_MODEL, object: 'model', created: CREATED, owned_by: 'inline' }],
    }))
    return
  }
  if (request.method === 'POST' && path === '/openai/v1/chat/completions') {
    await handleChat(request, response, options, counters, state)
    return
  }

  counters.errors++
  response.writeHead(404, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ error: { message: 'not found' } }))
}

function markerFor(scenario: string, options?: { seed?: number; speed?: number }): string {
  let marker = `[[inline:${scenario}`
  if (options?.seed !== undefined) marker += ` seed=${options.seed}`
  if (options?.speed !== undefined) marker += ` speed=${options.speed}`
  return `${marker}]]`
}

export const inlineStubUpstream: UpstreamFactory = {
  kind: 'inline',
  available: () => true,

  async start(options: UpstreamStartOptions = {}): Promise<UpstreamHandle> {
    const counters: Counters = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      errors: 0,
    }
    const state: SignalState = {
      chatCalls: 0,
      window: new Date().toISOString().slice(0, 10),
    }
    const server = createServer((request, response) => {
      void route(request, response, options, counters, state).catch(() => {
        counters.errors++
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'inline stub failure' } }))
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })

    const address = server.address() as AddressInfo | null
    if (address === null || typeof address === 'string') {
      server.close()
      throw new Error('inline stub failed to bind a port')
    }

    let closePromise: Promise<void> | null = null
    return {
      kind: 'inline',
      version: VERSION,
      openaiBaseUrl: `http://127.0.0.1:${address.port}/openai/v1`,
      upstreamModel: UPSTREAM_MODEL,
      markerFor,
      stats(): UpstreamStats {
        return {
          requests: counters.requests,
          promptTokens: counters.promptTokens,
          completionTokens: counters.completionTokens,
          totalTokens: counters.totalTokens,
          errors: counters.errors,
        }
      },
      close(): Promise<void> {
        if (closePromise === null) {
          closePromise = new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
          })
        }
        return closePromise
      },
    }
  },
}
