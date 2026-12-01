import { GatewayError } from '../src/errors.ts'
import { describe, expect, it } from 'vitest'
import {
  formatTraceparent,
  generateTraceId,
  parseChatRequest,
  parseTraceparent,
  renderChunkFrames,
  renderOpenAICompletion,
  renderOpenAIModels,
  renderOpenAIStream,
  renderUsage,
  requestIdFrom,
  traceparent,
} from '../src/codec.ts'
import type { GatewayRequest, StreamChunk } from '../src/types.ts'

const request: GatewayRequest = {
  requestId: 'req_1',
  model: 'mock-chat',
  messages: [{ role: 'user', content: 'hi' }],
  stream: true,
  metadata: new Map(),
}

describe('the inbound codec', () => {
  it('parses a valid chat-completion body', () => {
    const parsed = parseChatRequest({
      model: 'mock-chat',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      stream: true,
    }, 'req_1')

    expect(parsed.model).toBe('mock-chat')
    expect(parsed.requestId).toBe('req_1')
    expect(parsed.stream).toBe(true)
    expect(parsed.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ])
  })

  it('normalizes an assistant message\'s tool calls', () => {
    const parsed = parseChatRequest({
      model: 'mock-chat',
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_1', function: { name: 'search', arguments: '{"q":"x"}' } },
          ],
        },
      ],
    }, 'req_1')

    expect(parsed.messages[0]).toEqual({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'search', arguments: '{"q":"x"}' }],
    })
  })

  it('rejects a non-object body', () => {
    expect(() => parseChatRequest('nope', 'req_1')).toThrow(GatewayError)
    expect(() => parseChatRequest([], 'req_1')).toThrow(GatewayError)
  })

  it('rejects a missing or empty model', () => {
    expect(() => parseChatRequest({ messages: [{ role: 'user', content: 'hi' }] }, 'req_1')).toThrow(/model/)
    expect(() => parseChatRequest({ model: '', messages: [{ role: 'user', content: 'hi' }] }, 'req_1')).toThrow(/model/)
  })

  it('rejects a non-array messages field', () => {
    expect(() => parseChatRequest({ model: 'm', messages: 'nope' }, 'req_1')).toThrow(/messages/)
  })

  it('rejects an empty messages array', () => {
    // A `200` with `choices: []` (or a bare `[DONE]`) is a false success: the
    // request asked for a completion of nothing.
    try {
      parseChatRequest({ model: 'm', messages: [] }, 'req_1')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayError)
      expect((error as GatewayError).status).toBe(400)
      expect((error as GatewayError).code).toBe('invalid_request')
      expect((error as GatewayError).message).toBe('the messages field must contain at least one message')
    }
  })

  it('rejects an invalid message role or content', () => {
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'admin' }] }, 'req_1')).toThrow(/role/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 42 }] }, 'req_1')).toThrow(/content/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'tool', content: 'x' }] }, 'req_1')).toThrow(/tool_call_id/)
  })

  it('fails with the structured error taxonomy', () => {
    try {
      parseChatRequest({ model: 'm', messages: 'nope' }, 'req_1')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayError)
      expect((error as GatewayError).code).toBe('invalid_request')
      expect((error as GatewayError).status).toBe(400)
    }
  })
})

describe('served-model rendering', () => {
  it('uses the resolved route model in buffered and streamed bodies', () => {
    const routed: GatewayRequest = { ...request, stream: false, route: { model: 'served-model' } }
    const body = renderOpenAICompletion([{ type: 'finish', reason: 'stop' }], routed) as Record<string, unknown>
    expect(body.model).toBe('served-model')
    const frame = renderChunkFrames({ type: 'finish', reason: 'stop' }, { ...routed, stream: true }).frames[0]!
    expect(JSON.parse(frame.text.slice(6)).model).toBe('served-model')
  })
})

describe('the outbound codec', () => {
  it('renders text deltas as OpenAI streaming frames', () => {
    const chunk: StreamChunk = { type: 'text-delta', index: 0, text: 'hello' }
    const rendered = renderChunkFrames(chunk, request)
    expect(rendered.done).toBe(false)
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6))
    expect(frame.choices[0].delta.content).toBe('hello')
    expect(frame.choices[0].finish_reason).toBeNull()
  })

  it('renders a finish chunk with the terminal frame', () => {
    const rendered = renderChunkFrames({ type: 'finish', reason: 'stop' }, request)
    expect(rendered.done).toBe(true)
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6))
    expect(frame.choices[0].finish_reason).toBe('stop')
  })

  it('renders a tool-call delta\'s arguments', () => {
    const rendered = renderChunkFrames(
      { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' },
      request,
    )
    const frame = JSON.parse(rendered.frames[0]!.text.slice(6))
    expect(frame.choices[0].delta.tool_calls[0]).toMatchObject({
      index: 0,
      id: 'call_1',
      function: { name: 'search', arguments: '{"q":' },
    })
  })

  it('renders a full stream and terminates with [DONE]', async () => {
    async function* chunks(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: 'a' }
      yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } }
      yield { type: 'finish', reason: 'stop' }
    }
    const frames: string[] = []
    for await (const frame of renderOpenAIStream(request, chunks())) frames.push(frame)
    // text delta, usage, finish, then the terminal frame.
    expect(frames).toHaveLength(4)
    expect(frames[3]).toBe('data: [DONE]\n\n')
  })

  it('renders a completed request as the JSON completion body', () => {
    const body = renderOpenAICompletion([
      { type: 'text-delta', index: 0, text: 'answer' },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } },
    ], request)
    const completion = body as { choices: Array<{ message: { content: string } }>; usage: { total_tokens: number } }
    expect(completion.choices[0].message.content).toBe('answer')
    expect(completion.usage.total_tokens).toBe(6)
  })

  it('renders usage in the OpenAI wire shape', () => {
    expect(renderUsage({ inputTokens: 2, outputTokens: 1, totalTokens: 3 })).toMatchObject({
      prompt_tokens: 2,
      completion_tokens: 1,
      total_tokens: 3,
    })
  })
})

describe('the models list', () => {
  it('renders the registry as the OpenAI list shape', () => {
    const body = renderOpenAIModels([{ id: 'mock-chat', provider: 'mock' }])
    expect(body).toEqual({
      object: 'list',
      data: [{ id: 'mock-chat', object: 'model', owned_by: 'mock', created: 0 }],
    })
  })

  it('keeps the list byte-stable when the input carries detail facts', () => {
    // The list ignores the detail facts: a caller may hand the renderer the
    // same descriptor it hands the detail form, and the list must not grow.
    const body = renderOpenAIModels([{
      id: 'chat-alias',
      provider: 'openai',
      capabilities: ['chat', 'tools'],
      tiers: ['fast'],
      region: 'eu-west',
      servingModel: 'gpt-4o-2026-01-01',
    }])
    expect(JSON.stringify(body)).toBe(JSON.stringify({
      object: 'list',
      data: [{ id: 'chat-alias', object: 'model', owned_by: 'openai', created: 0 }],
    }))
  })

  it('renders one descriptor in the detail form with the field order intact', () => {
    const body = renderOpenAIModels([{
      id: 'chat-alias',
      provider: 'openai',
      capabilities: ['chat', 'tools'],
      tiers: ['fast', 'balanced'],
      region: 'eu-west',
      servingModel: 'gpt-4o-2026-01-01',
    }], { detail: true })
    expect(JSON.stringify(body)).toBe(JSON.stringify({
      id: 'chat-alias',
      object: 'model',
      created: 0,
      owned_by: 'openai',
      capabilities: ['chat', 'tools'],
      tiers: ['fast', 'balanced'],
      region: 'eu-west',
      serving_model: 'gpt-4o-2026-01-01',
    }))
  })

  it('fills the detail defaults: gateway owner, empty facts, null region, id as serving model', () => {
    expect(renderOpenAIModels([{ id: 'local-model' }], { detail: true })).toEqual({
      id: 'local-model',
      object: 'model',
      created: 0,
      owned_by: 'aifudogs',
      capabilities: [],
      tiers: [],
      region: null,
      serving_model: 'local-model',
    })
  })

  it('refuses a detail request for more than one model', () => {
    expect(() => renderOpenAIModels([{ id: 'a' }, { id: 'b' }], { detail: true }))
      .toThrow(/exactly one model/)
    expect(() => renderOpenAIModels([], { detail: true })).toThrow(/exactly one model/)
  })
})

describe('request ids and trace context', () => {
  it('reads a client-supplied request id', () => {
    expect(requestIdFrom({ 'x-request-id': 'client-1' })).toBe('client-1')
    expect(requestIdFrom({})).toBeUndefined()
  })

  it('builds a W3C traceparent', () => {
    const header = traceparent('0123456789abcdef0123456789abcdef')
    expect(header).toBe('00-0123456789abcdef0123456789abcdef-0123456789abcdef-01')
  })

  it('generates a 32-hex trace id', () => {
    expect(generateTraceId()).toMatch(/^[0-9a-f]{32}$/)
  })

  it('parses a well-formed traceparent', () => {
    expect(parseTraceparent('00-0123456789abcdef0123456789abcdef-0123456789abcdef-01')).toEqual({
      version: '00',
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      sampled: true,
    })
  })

  it('ignores a malformed traceparent', () => {
    for (const header of [
      'garbage',
      '00-xyz-0123456789abcdef-01',
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-ff',
      '00-00000000000000000000000000000000-0123456789abcdef-01',
      'ff-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
      undefined,
    ]) {
      expect(parseTraceparent(header)).toBeUndefined()
    }
  })

  it('round-trips a trace context', () => {
    const trace = { version: '00', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: false }
    expect(parseTraceparent(formatTraceparent(trace))).toEqual(trace)
  })
})

describe('the inbound parameters', () => {
  const body = {
    model: 'mock-chat',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.2,
    top_p: 0.9,
    max_completion_tokens: 256,
    stop: ['END'],
    presence_penalty: 0.1,
    frequency_penalty: -0.1,
    seed: 7,
    response_format: { type: 'json_object' },
    tools: [{
      type: 'function',
      function: { name: 'search', description: 'look up', parameters: { type: 'object' }, strict: true },
    }],
    tool_choice: { type: 'function', function: { name: 'search' } },
    parallel_tool_calls: false,
    user: 'user-1',
    n: 1,
  }

  it('parses every accepted parameter onto the canonical request', () => {
    const parsed = parseChatRequest(body, 'req_1')
    expect(parsed.parameters).toEqual({
      temperature: 0.2,
      topP: 0.9,
      maxTokens: 256,
      maxTokensField: 'max_completion_tokens',
      stop: ['END'],
      presencePenalty: 0.1,
      frequencyPenalty: -0.1,
      seed: 7,
      responseFormat: { type: 'json_object' },
      tools: [{
        type: 'function',
        function: { name: 'search', description: 'look up', parameters: { type: 'object' }, strict: true },
      }],
      toolChoice: { type: 'function', function: { name: 'search' } },
      parallelToolCalls: false,
      user: 'user-1',
      n: 1,
    })
  })

  it('records the wire name the client used for the completion ceiling', () => {
    expect(parseChatRequest({ ...body, max_completion_tokens: undefined, max_tokens: 64 }, 'req_1').parameters)
      .toMatchObject({ maxTokens: 64, maxTokensField: 'max_tokens' })
  })

  it('omits the parameters object when the client sent none', () => {
    const parsed = parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'req_1')
    expect(parsed.parameters).toBeUndefined()
    expect('parameters' in parsed).toBe(false)
  })

  it('treats a null parameter as absent', () => {
    const parsed = parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: null, top_p: 0.5 }, 'req_1')
    expect(parsed.parameters).toEqual({ topP: 0.5 })
  })

  it('rejects an unknown field by name', () => {
    try {
      parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], service_tier: 'auto' }, 'req_1')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayError)
      expect((error as GatewayError).status).toBe(400)
      expect((error as GatewayError).message).toContain('service_tier')
      expect((error as GatewayError).details).toMatchObject({ field: 'service_tier' })
    }
  })

  it('rejects reasoning_effort and requested log probabilities, and accepts stream_options', () => {
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }, 'req_1'))
      .toThrow(/reasoning_effort/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: true }, 'req_1')).toThrow(/logprobs/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], top_logprobs: 2 }, 'req_1')).toThrow(/top_logprobs/)
    // `logprobs: false` asks for the default and is honoured by doing nothing.
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: false }, 'req_1').parameters).toBeUndefined()
    // `stream_options.include_usage` asks for a frame the gateway always sends;
    // it is accepted and ignored rather than refused (opencode sends it always).
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true } }, 'req_1').parameters)
      .toBeUndefined()
  })

  it('rejects more than one choice', () => {
    try {
      parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 2 }, 'req_1')
      expect.unreachable()
    } catch (error) {
      expect((error as GatewayError).message).toContain('n field')
      expect((error as GatewayError).details).toMatchObject({ field: 'n' })
    }
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 1 }, 'req_1').parameters).toEqual({ n: 1 })
  })

  it('rejects an out-of-range temperature and a non-integer ceiling', () => {
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 3 }, 'req_1')).toThrow(/temperature/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 1.5 }, 'req_1')).toThrow(/max_tokens/)
  })

  it('rejects both completion-ceiling spellings in one body', () => {
    expect(() => parseChatRequest({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 10,
      max_completion_tokens: 10,
    }, 'req_1')).toThrow(/max_tokens and max_completion_tokens/)
  })

  it('rejects a malformed tool and tool choice', () => {
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'web_search' }] }, 'req_1'))
      .toThrow(/tools\[0\]\.type/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function' }] }, 'req_1'))
      .toThrow(/tools\[0\]\.function/)
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], tool_choice: 'sometimes' }, 'req_1'))
      .toThrow(/tool_choice/)
  })
})

describe('multimodal content', () => {
  const arrayContent = [
    { type: 'text', text: 'what is this?' },
    { type: 'image_url', image_url: { url: 'https://example.test/a.png', detail: 'high' } },
  ]

  it('accepts the content-parts array for a vision model', () => {
    const parsed = parseChatRequest({
      model: 'vision-model',
      messages: [{ role: 'user', content: arrayContent }],
    }, 'req_1', { vision: true })

    expect(parsed.messages[0]).toEqual({
      role: 'user',
      content: 'what is this?',
      parts: [
        { type: 'text', text: 'what is this?' },
        { type: 'image_url', imageUrl: { url: 'https://example.test/a.png', detail: 'high' } },
      ],
    })
  })

  it('refuses the array when the model does not declare vision', () => {
    try {
      parseChatRequest({ model: 'text-model', messages: [{ role: 'user', content: arrayContent }] }, 'req_1')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(GatewayError)
      expect((error as GatewayError).status).toBe(400)
      expect((error as GatewayError).message).toContain('vision')
      expect((error as GatewayError).details).toMatchObject({ index: 0, capability: 'vision' })
    }
  })

  it('keeps the string form exactly as it was', () => {
    const parsed = parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'plain' }] }, 'req_1')
    expect(parsed.messages[0]).toEqual({ role: 'user', content: 'plain' })
    expect('parts' in parsed.messages[0]!).toBe(false)
  })

  it('refuses an unsupported part type, naming its index', () => {
    try {
      parseChatRequest({
        model: 'vision-model',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'audio', data: 'x' }] }],
      }, 'req_1', { vision: true })
      expect.unreachable()
    } catch (error) {
      expect((error as GatewayError).message).toContain('messages[0].content[1]')
      expect((error as GatewayError).details).toMatchObject({ index: 0, part: 1 })
    }
  })

  it('refuses a malformed image part', () => {
    expect(() => parseChatRequest({
      model: 'vision-model',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: '' } }] }],
    }, 'req_1', { vision: true })).toThrow(/image_url\.url/)

    expect(() => parseChatRequest({
      model: 'vision-model',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://x.test/a.png', detail: 'ultra' } }] }],
    }, 'req_1', { vision: true })).toThrow(/detail/)
  })
})

describe('the non-streaming body', () => {
  it('renders collected tool calls', () => {
    const body = renderOpenAICompletion([
      { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'search', argumentsDelta: '{"q":' },
      { type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '"x"}' },
      { type: 'finish', reason: 'tool-calls' },
    ], request)
    const completion = body as {
      choices: Array<{ message: { content: string; tool_calls?: Array<Record<string, unknown>> }; finish_reason: string }>
    }
    expect(completion.choices[0]!.message.tool_calls).toEqual([
      { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{"q":"x"}' } },
    ])
    expect(completion.choices[0]!.finish_reason).toBe('tool_calls')
  })

  it('orders several tool calls by their index and defaults a missing id', () => {
    const body = renderOpenAICompletion([
      { type: 'tool-call-delta', index: 1, id: 'call_b', name: 'b', argumentsDelta: '{}' },
      { type: 'tool-call-delta', index: 0, id: '', name: 'a', argumentsDelta: '' },
    ], request)
    type RenderedToolCall = { id: string; function: { name: string; arguments: string } }
    const message = (body as { choices: Array<{ message: { tool_calls: RenderedToolCall[] } }> })
      .choices[0]!.message
    expect(message.tool_calls.map(call => call.id)).toEqual(['call_0', 'call_b'])
    expect(message.tool_calls[0]!.function).toEqual({ name: 'a', arguments: '{}' })
  })

  it('renders reasoning tokens and reasoning content', () => {
    const body = renderOpenAICompletion([
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'text-delta', index: 0, text: 'answer' },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7, reasoningTokens: 2 } },
    ], request)
    const completion = body as {
      choices: Array<{ message: { content: string; reasoning_content?: string } }>
      usage: { completion_tokens_details?: { reasoning_tokens?: number } }
    }
    expect(completion.choices[0]!.message).toMatchObject({ content: 'answer', reasoning_content: 'thinking' })
    expect(completion.usage.completion_tokens_details).toEqual({ reasoning_tokens: 2 })
  })

  it('omits usage when the provider reported none, rather than rendering zeros', () => {
    const body = renderOpenAICompletion([{ type: 'text-delta', index: 0, text: 'answer' }], request)
    expect('usage' in body).toBe(false)
    expect(renderUsage(undefined)).toBeUndefined()
    expect(renderUsage({ inputTokens: 0, outputTokens: 0 })).toMatchObject({ total_tokens: 0 })
  })
})
