// SPDX-License-Identifier: Apache-2.0
/**
 * The wire codec's refusal and omission boundaries.
 *
 * `codec.spec.ts` proves the happy path. This file proves the other half of the
 * contract: every malformed field is refused by name with a structured 400
 * (never a stack trace), and every optional wire field is *omitted* from the
 * canonical shape rather than materialised as a default. The two are one
 * property — the codec either forwards what the client sent or refuses it, and
 * never invents a field the client did not.
 */

import { describe, expect, it } from 'vitest'
import { GatewayError } from '../src/errors.ts'
import {
  formatTraceparent,
  parseChatRequest,
  parseTraceparent,
  renderChunkFrames,
  renderOpenAIModels,
  renderUsage,
  requestIdFrom,
  traceparent,
} from '../src/codec.ts'
import type { GatewayRequest } from '../src/types.ts'

const request: GatewayRequest = {
  requestId: 'req_1',
  model: 'mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

/** The body skeleton every parameter case shares. */
function body(extra: Record<string, unknown>): Record<string, unknown> {
  return { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }], ...extra }
}

/** Parse a body and return the thrown error, failing the test when none. */
function rejection(extra: Record<string, unknown>): GatewayError {
  try {
    parseChatRequest(body(extra), 'req_1')
  } catch (error) {
    if (error instanceof GatewayError) return error
    throw error
  }
  throw new Error('the codec accepted a body it should have refused')
}

describe('the inbound codec boundaries', () => {
  it('refuses a message entry that is not an object', () => {
    expect(() => parseChatRequest(body({ messages: ['hi'] }), 'req_1'))
      .toThrow(/messages\[0\] must be an object/)
  })

  it('treats a null or absent content as the empty string', () => {
    const parsed = parseChatRequest(body({
      messages: [{ role: 'user', content: null }, { role: 'user' }],
    }), 'req_1')
    expect(parsed.messages).toEqual([
      { role: 'user', content: '' },
      { role: 'user', content: '' },
    ])
  })

  it('refuses a content part that is not an object', () => {
    const error = (() => {
      try {
        parseChatRequest(body({
          messages: [{ role: 'user', content: [null] }],
        }), 'req_1', { vision: true })
      } catch (thrown) {
        return thrown as GatewayError
      }
      throw new Error('a null content part was accepted')
    })()
    expect(error.message).toContain('messages[0].content[0] must be an object')
    expect(error.details).toMatchObject({ index: 0, part: 0 })
  })

  it('refuses a text part whose text is not a string', () => {
    expect(() => parseChatRequest(body({
      messages: [{ role: 'user', content: [{ type: 'text', text: 42 }] }],
    }), 'req_1', { vision: true })).toThrow(/messages\[0\]\.content\[0\]\.text must be a string/)
  })

  it('omits the detail field when an image part carries none', () => {
    const parsed = parseChatRequest(body({
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png' } }] }],
    }), 'req_1', { vision: true })
    expect(parsed.messages[0]!.parts).toEqual([
      { type: 'image_url', imageUrl: { url: 'https://x.test/a.png' } },
    ])
    expect('detail' in (parsed.messages[0]!.parts![0] as { imageUrl: object }).imageUrl).toBe(false)
  })

  it('refuses a sampling parameter that is not a finite number', () => {
    expect(rejection({ temperature: '0.5' }).message).toContain('temperature field must be a number')
    expect(rejection({ top_p: Number.POSITIVE_INFINITY }).message).toContain('top_p field must be a number')
  })

  it('refuses a completion ceiling below one', () => {
    const error = rejection({ max_tokens: 0 })
    expect(error.message).toContain('max_tokens field must be between 1')
    expect(error.details).toMatchObject({ field: 'max_tokens' })
  })

  it('refuses a flag that is not a boolean', () => {
    expect(rejection({ parallel_tool_calls: 'yes' }).message)
      .toContain('parallel_tool_calls field must be a boolean')
  })

  it('refuses a user field that is not a non-empty string', () => {
    expect(rejection({ user: 42 }).message).toContain('user field must be a non-empty string')
    expect(rejection({ user: '' }).message).toContain('user field must be a non-empty string')
  })

  it('accepts a single stop string and refuses an empty one', () => {
    expect(parseChatRequest(body({ stop: 'END' }), 'req_1').parameters).toEqual({ stop: 'END' })
    expect(rejection({ stop: '' }).message).toContain('stop field must not be an empty string')
  })

  it('refuses a stop value that is neither a string nor an array', () => {
    expect(rejection({ stop: 42 }).message)
      .toContain('stop field must be a string or an array of strings')
  })

  it('refuses more than four stop sequences and a non-string entry', () => {
    expect(rejection({ stop: ['a', 'b', 'c', 'd', 'e'] }).message)
      .toContain('stop field accepts at most 4 sequences')
    const entry = rejection({ stop: ['ok', 7] })
    expect(entry.message).toContain('stop[1] must be a non-empty string')
    expect(entry.details).toMatchObject({ field: 'stop', index: 1 })
  })

  it('refuses a malformed tool definition at every field', () => {
    expect(rejection({ tools: 'search' }).message).toContain('tools field must be an array')
    expect(rejection({ tools: ['search'] }).message).toContain('tools[0] must be an object')
    expect(rejection({ tools: [{ type: 'function', function: {} }] }).message)
      .toContain('tools[0].function.name must be a non-empty string')
    expect(rejection({ tools: [{ type: 'function', function: { name: 'f', description: 42 } }] }).message)
      .toContain('tools[0].function.description must be a string')
    expect(rejection({ tools: [{ type: 'function', function: { name: 'f', parameters: 'schema' } }] }).message)
      .toContain('tools[0].function.parameters must be an object')
    expect(rejection({ tools: [{ type: 'function', function: { name: 'f', strict: 'yes' } }] }).message)
      .toContain('tools[0].function.strict must be a boolean')
  })

  it('accepts a tool with only a name and omits the optional keys', () => {
    const parsed = parseChatRequest(body({
      tools: [{ type: 'function', function: { name: 'search' } }],
    }), 'req_1')
    expect(parsed.parameters?.tools).toEqual([
      { type: 'function', function: { name: 'search' } },
    ])
    const fn = parsed.parameters!.tools![0]!.function
    expect(Object.keys(fn)).toEqual(['name'])
  })

  it('accepts the three tool-choice literals verbatim', () => {
    for (const choice of ['auto', 'none', 'required'] as const) {
      expect(parseChatRequest(body({ tool_choice: choice }), 'req_1').parameters).toEqual({ toolChoice: choice })
    }
  })

  it('refuses a tool choice whose function selection has no name', () => {
    expect(rejection({ tool_choice: { type: 'function', function: 'search' } }).message)
      .toContain('tool_choice.function.name must be a non-empty string')
    expect(rejection({ tool_choice: { type: 'function', function: {} } }).message)
      .toContain('tool_choice.function.name must be a non-empty string')
  })

  it('parses the text and minimal json_schema response formats', () => {
    expect(parseChatRequest(body({ response_format: { type: 'text' } }), 'req_1').parameters)
      .toEqual({ responseFormat: { type: 'text' } })
    const schema = parseChatRequest(body({ response_format: { type: 'json_schema', json_schema: { name: 'answer' } } }), 'req_1')
    const format = schema.parameters?.responseFormat as { type: string; json_schema: object }
    expect(format).toEqual({ type: 'json_schema', json_schema: { name: 'answer' } })
    expect(Object.keys(format.json_schema)).toEqual(['name'])
  })

  it('keeps every optional json_schema field the client sent', () => {
    const parsed = parseChatRequest(body({
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'answer',
          description: 'the answer',
          schema: { type: 'object' },
          strict: true,
        },
      },
    }), 'req_1')
    expect(parsed.parameters?.responseFormat).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'answer',
        description: 'the answer',
        schema: { type: 'object' },
        strict: true,
      },
    })
  })

  it('refuses a malformed response format at every field', () => {
    expect(rejection({ response_format: 'json' }).message).toContain('response_format field must be an object')
    expect(rejection({ response_format: { type: 'json_schema' } }).message)
      .toContain('response_format.json_schema field must be an object')
    expect(rejection({ response_format: { type: 'json_schema', json_schema: {} } }).message)
      .toContain('response_format.json_schema.name must be a non-empty string')
    expect(rejection({
      response_format: { type: 'json_schema', json_schema: { name: 's', description: 42 } },
    }).message).toContain('response_format.json_schema.description must be a string')
    expect(rejection({
      response_format: { type: 'json_schema', json_schema: { name: 's', schema: 'object' } },
    }).message).toContain('response_format.json_schema.schema must be an object')
    expect(rejection({
      response_format: { type: 'json_schema', json_schema: { name: 's', strict: 'yes' } },
    }).message).toContain('response_format.json_schema.strict must be a boolean')
    expect(rejection({ response_format: { type: 'xml' } }).message)
      .toContain('response_format.type must be "text", "json_object", or "json_schema"')
  })

  it('refuses a malformed assistant tool-call list', () => {
    expect(() => parseChatRequest(body({
      messages: [{ role: 'assistant', content: '', tool_calls: 'none' }],
    }), 'req_1')).toThrow(/messages\[0\]\.tool_calls must be an array/)
    expect(() => parseChatRequest(body({
      messages: [{ role: 'assistant', content: '', tool_calls: ['none'] }],
    }), 'req_1')).toThrow(/messages\[0\]\.tool_calls\[0\] must be an object/)
  })

  it('normalizes a tool message and its call id', () => {
    const parsed = parseChatRequest(body({
      messages: [{ role: 'tool', content: 'result', tool_call_id: 'call_1' }],
    }), 'req_1')
    expect(parsed.messages[0]).toEqual({ role: 'tool', content: 'result', toolCallId: 'call_1' })
  })

  it('defaults a tool call that omits its id and function', () => {
    const parsed = parseChatRequest(body({
      messages: [{ role: 'assistant', content: '', tool_calls: [{}, { function: { name: 'search', arguments: '{}' } }] }],
    }), 'req_1')
    expect(parsed.messages[0]!.toolCalls).toEqual([
      { id: 'call_0_0', name: '', arguments: '{}' },
      { id: 'call_0_1', name: 'search', arguments: '{}' },
    ])
  })
})

describe('the outbound codec boundaries', () => {
  it('renders a reasoning delta as reasoning_content', () => {
    const rendered = renderChunkFrames({ type: 'reasoning-delta', index: 0, text: 'thinking' }, request, 0)
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6))
    expect(frame.choices[0].delta).toEqual({ reasoning_content: 'thinking' })
    expect(rendered.done).toBe(false)
  })

  it('omits the name and arguments a tool-call delta does not carry', () => {
    const rendered = renderChunkFrames(
      { type: 'tool-call-delta', index: 2, id: 'call_2', argumentsDelta: '' },
      request,
      0,
    )
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6))
    expect(frame.choices[0].delta.tool_calls[0]).toEqual({
      index: 2,
      id: 'call_2',
      function: {},
    })
  })

  it('renders an abnormal finish as a terminal error frame', () => {
    const upstream = renderChunkFrames({ type: 'finish', reason: 'error' }, request, 0)
    expect(upstream.done).toBe(true)
    expect(JSON.parse(upstream.frames[0]!.text.slice(6)).error).toEqual({
      code: 'upstream_error',
      message: 'the upstream stream failed',
    })

    const cancelled = renderChunkFrames({ type: 'finish', reason: 'cancelled' }, request, 0)
    expect(cancelled.done).toBe(true)
    expect(JSON.parse(cancelled.frames[0]!.text.slice(6)).error).toEqual({
      code: 'request_aborted',
      message: 'the request was terminated',
    })
  })

  it('names the requested address, the attempted pairs and the failure class when told to', () => {
    // Model groups v2 §5.3: the frame still carries the served model in
    // `model`, and the request's own facts travel inside `error` under
    // additive keys an older client ignores.
    const routed: GatewayRequest = {
      ...request,
      model: 'v_chat',
      route: { model: 'chat', provider: 'p2' },
    }
    const rendered = renderChunkFrames({
      type: 'finish',
      reason: 'error',
      error: {
        code: 'upstream_error',
        message: 'the upstream stream failed',
        requestedModel: 'v_chat',
        attempts: [{ provider: 'p1', model: 'chat' }, { provider: 'p2', model: 'chat' }],
        failureClass: 'server',
      },
    }, routed, 0)
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6)) as Record<string, unknown>
    expect(frame.model).toBe('chat')
    expect(frame.error).toEqual({
      code: 'upstream_error',
      message: 'the upstream stream failed',
      requested_model: 'v_chat',
      attempts: [{ provider: 'p1', model: 'chat' }, { provider: 'p2', model: 'chat' }],
      failure_class: 'server',
    })
  })

  it('maps a length finish reason to the wire spelling', () => {
    const rendered = renderChunkFrames({ type: 'finish', reason: 'length' }, request, 0)
    expect(JSON.parse(rendered.frames[0]!.text.slice(6)).choices[0].finish_reason).toBe('length')
  })

  it('renders the cache-read detail block when the provider reported one', () => {
    expect(renderUsage({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 8 })).toEqual({
      prompt_tokens: 10,
      completion_tokens: 2,
      total_tokens: 12,
      prompt_tokens_details: { cached_tokens: 8 },
    })
  })

  it('renders a sampled trace context from the canonical form', () => {
    expect(formatTraceparent({
      version: '00',
      traceId: 'a'.repeat(32),
      spanId: 'b'.repeat(16),
      sampled: true,
    })).toBe(`00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`)
  })

  it('labels a model without a provider as owned by the gateway', () => {
    expect(renderOpenAIModels([{ id: 'local-model' }])).toEqual({
      object: 'list',
      data: [{ id: 'local-model', object: 'model', owned_by: 'aifudogs', created: 0 }],
    })
  })
})

describe('request ids and trace context boundaries', () => {
  it('takes the first element of a repeated request-id header', () => {
    expect(requestIdFrom({ 'x-request-id': ['first', 'second'] })).toBe('first')
  })

  it('ignores an empty request id rather than forwarding it', () => {
    expect(requestIdFrom({ 'x-request-id': '' })).toBeUndefined()
  })

  it('renders an unsampled traceparent with the zero flag', () => {
    expect(traceparent('a'.repeat(32), false)).toBe(`00-${'a'.repeat(32)}-${'a'.repeat(16)}-00`)
  })

  it('reads a repeated traceparent header and ignores an empty one', () => {
    const traceId = '0123456789abcdef0123456789abcdef'
    expect(parseTraceparent([`00-${traceId}-0123456789abcdef-01`])).toMatchObject({ traceId, sampled: true })
    expect(parseTraceparent([] as unknown as string[])).toBeUndefined()
  })
})
