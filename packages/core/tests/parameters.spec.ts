// SPDX-License-Identifier: Apache-2.0
/**
 * The chat-parameter table's round trip.
 *
 * One table drives both directions of the wire codec, so the strongest gate is
 * a golden map: every canonical parameter → the wire body the adapter builds →
 * the same canonical parameters again. A parameter that parses but is not
 * serialized (the accept-and-ignore bug) fails the exact wire equality;
 * a wire name that is not parsed fails the round trip back.
 *
 * Two further gates live outside this file:
 * - **Adding** a `ChatParameters` field without a spec fails `tsc` through
 *   `EveryChatParameterIsSpecified` in `../src/parameters.ts` (the `Exclude`
 *   over `keyof ChatParameters` stops satisfying `Assert<true>`).
 * - **Removing** a spec entry fails the wire-name lock below, and a removed
 *   canonical spec also drops its field from the golden wire body.
 */

import { describe, expect, it } from 'vitest'
import { parseChatRequest } from '../src/codec.ts'
import { isCanonicalParameterSpec, PARAMETER_SPECS } from '../src/parameters.ts'
import type { ChatParameters } from '../src/types.ts'

/**
 * Serialize canonical parameters exactly as the adapter does.
 *
 * This is deliberately the same three-line loop as `toWireParameters` in
 * `packages/provider/src/openai-compatible.ts`: the test owns no
 * knowledge the adapter lacks, and a spec's `encode` is what both call.
 */
function toWire(parameters: ChatParameters): Record<string, unknown> {
  const wire: Record<string, unknown> = {}
  for (const spec of PARAMETER_SPECS) {
    if (!isCanonicalParameterSpec(spec)) continue
    const encoded = spec.encode(parameters)
    if (encoded !== undefined) Object.assign(wire, encoded)
  }
  return wire
}

/** The canonical parameters, with every canonical field populated. */
const CANONICAL: ChatParameters = {
  temperature: 0.2,
  topP: 0.9,
  maxTokens: 256,
  maxTokensField: 'max_completion_tokens',
  stop: ['END', 'STOP'],
  presencePenalty: 0.1,
  frequencyPenalty: -0.1,
  seed: 7,
  responseFormat: {
    type: 'json_schema',
    json_schema: {
      name: 'answer',
      description: 'one short answer',
      schema: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
      strict: true,
    },
  },
  tools: [
    {
      type: 'function',
      function: {
        name: 'search',
        description: 'look up a fact',
        parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
      },
    },
  ],
  toolChoice: { type: 'function', function: { name: 'search' } },
  parallelToolCalls: false,
  user: 'user-42',
  n: 1,
}

/** The wire body {@link CANONICAL} must produce, in the adapter's key order. */
const WIRE: ReadonlyArray<readonly [string, unknown]> = [
  ['temperature', 0.2],
  ['top_p', 0.9],
  ['max_completion_tokens', 256],
  ['stop', ['END', 'STOP']],
  ['presence_penalty', 0.1],
  ['frequency_penalty', -0.1],
  ['seed', 7],
  ['response_format', CANONICAL.responseFormat],
  ['tools', CANONICAL.tools],
  ['tool_choice', { type: 'function', function: { name: 'search' } }],
  ['parallel_tool_calls', false],
  ['user', 'user-42'],
  ['n', 1],
]

/** The body skeleton the codec requires. */
const BODY = { model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }] as unknown[], ...Object.fromEntries(WIRE) }

describe('the chat-parameter table', () => {
  it('serializes every canonical parameter, in wire order', () => {
    expect(toWire(CANONICAL)).toEqual(Object.fromEntries(WIRE))
    // Byte identity depends on insertion order, which `toEqual` ignores.
    expect(Object.keys(toWire(CANONICAL))).toEqual(WIRE.map(([wire]) => wire))
  })

  it('parses the wire body back to the same canonical parameters', () => {
    expect(parseChatRequest(BODY, 'req_1').parameters).toEqual(CANONICAL)
  })

  it('round-trips canonical → wire → canonical for every spec', () => {
    const wire = toWire(CANONICAL)
    const back = parseChatRequest({ ...BODY, ...wire }, 'req_1').parameters
    expect(back).toEqual(CANONICAL)
    // Going forward again from what came back is the identity, so no field is
    // lost by a lossy canonical shape.
    expect(toWire(back ?? {})).toEqual(wire)
  })

  it('records the completion ceiling under the wire name the client chose', () => {
    expect(toWire({ maxTokens: 64 })).toEqual({ max_tokens: 64 })
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64 }, 'req_1').parameters)
      .toEqual({ maxTokens: 64, maxTokensField: 'max_tokens' })
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 64 }, 'req_1').parameters)
      .toEqual({ maxTokens: 64, maxTokensField: 'max_completion_tokens' })
  })

  it('serializes nothing for parameters the client did not set', () => {
    expect(toWire({})).toEqual({})
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, 'req_1').parameters).toBeUndefined()
  })

  it('declares exactly these wire fields', () => {
    // Removing a spec entry fails here even when the golden body would not
    // notice (a refusal or log-probability spec has no outbound field).
    expect(PARAMETER_SPECS.map(spec => spec.wire)).toEqual([
      'temperature',
      'top_p',
      'max_tokens',
      'max_completion_tokens',
      'stop',
      'presence_penalty',
      'frequency_penalty',
      'seed',
      'response_format',
      'tools',
      'tool_choice',
      'parallel_tool_calls',
      'user',
      'n',
      'logprobs',
      'top_logprobs',
      'stream_options',
      'reasoning_effort',
    ])
  })

  it('refuses the gateway-owned fields with the spec reason', () => {
    // The reason travels in the message, so the client learns what to do
    // instead; the strings are unchanged from the hand-written rejection list.
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' }, 'req_1'))
      .toThrow('the reasoning_effort field is not supported by the gateway — reasoning effort control is not supported')
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], top_logprobs: 2 }, 'req_1'))
      .toThrow('the top_logprobs field is not supported by the gateway')
  })

  it('accepts stream_options.include_usage, which the gateway already does', () => {
    // opencode and other OpenAI-compatible clients set this on every streamed
    // call; the gateway appends the usage frame itself, so the request is
    // honoured and nothing is stored.
    for (const includeUsage of [true, false]) {
      expect(parseChatRequest(
        { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: includeUsage } },
        'req_1',
      ).parameters).toBeUndefined()
    }
    // An empty object asks for nothing and is still well-formed.
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: {} }, 'req_1').parameters).toBeUndefined()
  })

  it('keeps the precise refusal for what stream_options cannot carry', () => {
    expect(() => parseChatRequest(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: 'yes' } },
      'req_1',
    )).toThrow('the stream_options.include_usage field must be a boolean')
    expect(() => parseChatRequest(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: { include_usage: true, chunk_usage: true } },
      'req_1',
    )).toThrow('the stream_options.chunk_usage field is not supported by the gateway')
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], stream_options: true }, 'req_1'))
      .toThrow('the stream_options field must be an object')
  })

  it('accepts logprobs: false and refuses logprobs: true', () => {
    expect(parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: false }, 'req_1').parameters).toBeUndefined()
    expect(() => parseChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], logprobs: true }, 'req_1'))
      .toThrow('the logprobs field is not supported by the gateway')
  })
})
