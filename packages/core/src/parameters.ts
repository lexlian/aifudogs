// SPDX-License-Identifier: Apache-2.0
/**
 * The chat-parameter table.
 *
 * An inbound OpenAI parameter is declared **once**, here, and both directions
 * of the wire codec are derived from the declaration:
 *
 * - {@link PARAMETER_SPECS} is keyed by wire name, so the inbound codec
 *   validates and parses exactly this set (unknown fields are refused by name);
 * - each canonical spec carries an `encode`, so the OpenAI-compatible adapter
 *   serializes exactly the same set — a field that parses has no way of being
 *   silently dropped on the way out.
 *
 * The failure this module exists to prevent is the accept-and-ignore bug
 * reintroduced by a forgotten third edit: a parameter added to the type and
 * the parser but never to the serializer. Adding a field to
 * {@link ChatParameters} without a spec here fails the build through
 * {@link EveryChatParameterIsSpecified}; deleting a spec fails the golden
 * round-trip test in `tests/parameters.spec.ts`.
 *
 * The gateway's own knobs live beside the fields they constrain rather than in
 * a separate rejection list: `reasoning_effort` carries a static `reject`
 * reason, `stream_options` and `logprobs` refuse only the forms the gateway
 * cannot honour (`include_usage` and `false` are accepted and ignored), and the
 * two completion-ceiling spellings share one canonical key with a `conflict`
 * message.
 */

import { GatewayError } from './errors.ts'
import type { ChatParameters, ResponseFormat, ToolChoice, ToolDefinition } from './types.ts'

/** A mutable view of the parameters, used while they are being validated. */
export type MutableChatParameters = { -readonly [K in keyof ChatParameters]: ChatParameters[K] }

/** Build a structured 400 for a field the gateway does not support. */
export function unsupportedField(field: string, reason?: string): GatewayError {
  return new GatewayError(
    'invalid_request',
    reason === undefined
      ? `the ${field} field is not supported by the gateway`
      : `the ${field} field is not supported by the gateway — ${reason}`,
    { field },
  )
}

/** The obligations every spec shares. */
interface ParameterSpecBase {
  /** The OpenAI wire name — `top_p`, `max_completion_tokens`, … */
  readonly wire: string
  /**
   * Why a client may not send the field at all.
   *
   * A spec with a reason is refused before `parse` runs, with the reason
   * appended to the standard "not supported by the gateway" message.
   */
  readonly reject?: string
}

/**
 * A wire field with exactly one canonical home.
 *
 * `encode` is required, not optional: a canonical parameter that is parsed but
 * never serialized is the bug this table exists to make unrepresentable.
 */
export interface CanonicalParameterSpec extends ParameterSpecBase {
  /** The canonical field the wire name sets. */
  readonly key: keyof ChatParameters
  /**
   * Validate the wire value and return the canonical value.
   *
   * Throws a structured `invalid_request` naming `field`, exactly as the
   * hand-written setters did before the table.
   */
  readonly parse: (value: unknown, field: string) => unknown
  /**
   * The wire fields to merge into the upstream body, or `undefined` when the
   * canonical value is absent.
   */
  readonly encode: (parameters: ChatParameters) => Record<string, unknown> | undefined
  /**
   * The refusal when a second wire name claims the same canonical key — used by
   * `max_tokens` / `max_completion_tokens`, which OpenAI treats as aliases.
   */
  readonly conflict?: string
  /**
   * Further canonical fields the wire name records.
   *
   * Only the completion ceiling uses it: whichever spelling the client sent is
   * echoed back under the same name, because OpenAI's newer models reject
   * `max_tokens`.
   */
  readonly implies?: (field: string) => Partial<MutableChatParameters>
}

/**
 * A wire field the gateway owns or cannot honour.
 *
 * It has no canonical key and is never serialized; its whole contribution is
 * either a static `reject` reason or a value-dependent refusal in `parse`
 * (`logprobs: false` and `stream_options.include_usage` are accepted and
 * ignored; `logprobs: true` and every other member of `stream_options` are
 * refused).
 */
export interface WireOnlyParameterSpec extends ParameterSpecBase {
  readonly key?: never
  readonly encode?: never
  /** Runs only when the field carries no static `reject` reason. */
  readonly parse?: (value: unknown, field: string) => void
}

/** One declaration of one inbound chat parameter. */
export type ParameterSpec = CanonicalParameterSpec | WireOnlyParameterSpec

/** Whether a spec parses onto a canonical field. */
export function isCanonicalParameterSpec(spec: ParameterSpec): spec is CanonicalParameterSpec {
  return spec.key !== undefined
}

/**
 * Forward one canonical field under its wire name.
 *
 * The common case: the canonical name and the wire name differ only in case,
 * and the value is already in wire shape (nested shapes excepted below).
 */
function forward<K extends keyof ChatParameters>(
  key: K,
  wire: string,
): (parameters: ChatParameters) => Record<string, unknown> | undefined {
  return parameters => (parameters[key] === undefined ? undefined : { [wire]: parameters[key] })
}

/**
 * The completion ceiling, under the wire name the client chose.
 *
 * Both ceiling specs share this one encoder, so a canonical `maxTokens` with
 * no `maxTokensField` (an in-process caller) still serializes once, as
 * `max_tokens`.
 */
function encodeMaxTokens(parameters: ChatParameters): Record<string, unknown> | undefined {
  if (parameters.maxTokens === undefined) return undefined
  return { [parameters.maxTokensField ?? 'max_tokens']: parameters.maxTokens }
}

/**
 * The accepted OpenAI parameters, in wire order.
 *
 * Order is the outbound body's key order, so the serialized request stays
 * byte-identical to the hand-written `toWireParameters` it replaces.
 */
export const PARAMETER_SPECS = [
  {
    wire: 'temperature',
    key: 'temperature',
    parse: (value, field) => requireNumber(value, field, 0, 2),
    encode: forward('temperature', 'temperature'),
  },
  {
    wire: 'top_p',
    key: 'topP',
    parse: (value, field) => requireNumber(value, field, 0, 1),
    encode: forward('topP', 'top_p'),
  },
  {
    // `max_tokens` and `max_completion_tokens` are OpenAI's two spellings of
    // one ceiling: they share the canonical key, refuse a second spelling, and
    // record which one was used so the adapter echoes it back.
    wire: 'max_tokens',
    key: 'maxTokens',
    conflict: 'send only one of max_tokens and max_completion_tokens',
    parse: (value, field) => requireInteger(value, field, 1, Number.MAX_SAFE_INTEGER),
    encode: encodeMaxTokens,
    implies: () => ({ maxTokensField: 'max_tokens' }),
  },
  {
    wire: 'max_completion_tokens',
    key: 'maxTokens',
    conflict: 'send only one of max_tokens and max_completion_tokens',
    parse: (value, field) => requireInteger(value, field, 1, Number.MAX_SAFE_INTEGER),
    encode: encodeMaxTokens,
    implies: () => ({ maxTokensField: 'max_completion_tokens' }),
  },
  {
    wire: 'stop',
    key: 'stop',
    parse: (value, field) => requireStop(value, field),
    encode: forward('stop', 'stop'),
  },
  {
    wire: 'presence_penalty',
    key: 'presencePenalty',
    parse: (value, field) => requireNumber(value, field, -2, 2),
    encode: forward('presencePenalty', 'presence_penalty'),
  },
  {
    wire: 'frequency_penalty',
    key: 'frequencyPenalty',
    parse: (value, field) => requireNumber(value, field, -2, 2),
    encode: forward('frequencyPenalty', 'frequency_penalty'),
  },
  {
    wire: 'seed',
    key: 'seed',
    parse: (value, field) => requireInteger(value, field, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
    encode: forward('seed', 'seed'),
  },
  {
    wire: 'response_format',
    key: 'responseFormat',
    parse: (value, field) => requireResponseFormat(value, field),
    encode: forward('responseFormat', 'response_format'),
  },
  {
    wire: 'tools',
    key: 'tools',
    parse: (value, field) => requireTools(value, field),
    encode: forward('tools', 'tools'),
  },
  {
    wire: 'tool_choice',
    key: 'toolChoice',
    parse: (value, field) => requireToolChoice(value, field),
    encode: forward('toolChoice', 'tool_choice'),
  },
  {
    wire: 'parallel_tool_calls',
    key: 'parallelToolCalls',
    parse: (value, field) => requireBoolean(value, field),
    encode: forward('parallelToolCalls', 'parallel_tool_calls'),
  },
  {
    wire: 'user',
    key: 'user',
    parse: (value, field) => requireString(value, field),
    encode: forward('user', 'user'),
  },
  {
    wire: 'n',
    key: 'n',
    parse: (value, field) => {
      const n = requireInteger(value, field, 1, Number.MAX_SAFE_INTEGER)
      if (n > 1) {
        throw new GatewayError(
          'invalid_request',
          'the n field greater than 1 is not supported — the gateway generates one choice per request',
          { field },
        )
      }
      return n
    },
    encode: forward('n', 'n'),
  },
  {
    wire: 'logprobs',
    parse: (value, field) => {
      // `false` asks for the default and is honoured by doing nothing; `true`
      // asks for a field neither renderer emits, so it is refused by name.
      if (requireBoolean(value, field)) throw unsupportedField(field)
    },
  },
  {
    wire: 'top_logprobs',
    parse: (_value, field) => {
      throw unsupportedField(field)
    },
  },
  {
    // `stream_options.include_usage` asks for the usage frame the gateway
    // appends itself on every streamed call, so the request is already
    // satisfied — accepted and ignored, like `logprobs: false`.
    //
    // It used to be refused outright, which broke clients that set it
    // unconditionally: opencode sends it on every streaming call and got a
    // 400 for asking for something the gateway does anyway. The object is
    // still validated, because accepting the field must not accept members
    // the gateway cannot honour.
    wire: 'stream_options',
    parse: (value, field) => {
      if (!isRecord(value)) {
        throw new GatewayError('invalid_request', `the ${field} field must be an object`, { field })
      }
      for (const [member, memberValue] of Object.entries(value)) {
        const name = `${field}.${member}`
        if (member !== 'include_usage') throw unsupportedField(name)
        // Either spelling means "carry on": the gateway decides the frame, and
        // `false` cannot turn it off, so the value is checked but not stored.
        if (memberValue !== undefined && memberValue !== null) requireBoolean(memberValue, name)
      }
    },
  },
  {
    // No budget mapping exists in the adapter.
    wire: 'reasoning_effort',
    reject: 'reasoning effort control is not supported',
  },
] as const satisfies readonly ParameterSpec[]

/** The specs by wire name: the lookup the inbound codec performs. */
export const PARAMETER_SPECS_BY_WIRE: ReadonlyMap<string, ParameterSpec> = new Map(
  PARAMETER_SPECS.map(spec => [spec.wire, spec]),
)

/**
 * The canonical keys the table covers.
 *
 * A union of the literal `key`s, so `Exclude` below is a compile-time diff
 * against `keyof ChatParameters`.
 */
type CoveredParameterKey = Extract<(typeof PARAMETER_SPECS)[number], { key: keyof ChatParameters }>['key']

/**
 * The canonical fields with no wire name of their own.
 *
 * `maxTokensField` records *which* ceiling field the client used; it is written
 * by the ceiling spec's `implies`, not by a spec of its own. Every other
 * canonical field above is covered by a spec, so adding a field to
 * {@link ChatParameters} without adding a spec makes the `Exclude` non-`never`
 * and the alias below fail to satisfy `true` — a build failure, not a silent
 * drop at runtime.
 */
type DerivedParameterKey = 'maxTokensField'

/** Assert that a compile-time predicate holds. */
type Assert<T extends true> = T

/** `true` only when two types are identical, not merely assignable. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

/**
 * The coverage gate: `never` when every canonical field has a spec (or is the
 * one derived field), so `Assert<false>` is a type error.
 *
 * The `Equal` branch guards the gate itself: a spec whose `key` was widened to
 * the whole `keyof ChatParameters` (an annotated helper returning
 * `CanonicalParameterSpec` did exactly that while this table was written) would
 * make `CoveredParameterKey` swallow every key and the `Exclude` pass
 * vacuously. The table must therefore cover a strict subset, never all of it.
 */
export type EveryChatParameterIsSpecified = Assert<
  Equal<CoveredParameterKey, keyof ChatParameters> extends true
    ? false
    : Exclude<keyof ChatParameters, CoveredParameterKey | DerivedParameterKey> extends never ? true : false
>

// ─────────────────────────────────────────────────────────────────────────────
// Field validation. Each helper throws the structured 400 the codec has always
// thrown, naming the wire field the client sent (never the canonical name).
// ─────────────────────────────────────────────────────────────────────────────

/** A finite number within a closed range. */
function requireNumber(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new GatewayError('invalid_request', `the ${field} field must be a number`, { field })
  }
  if (value < min || value > max) {
    throw new GatewayError('invalid_request', `the ${field} field must be between ${min} and ${max}`, { field })
  }
  return value
}

/** An integer within a closed range. */
function requireInteger(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new GatewayError('invalid_request', `the ${field} field must be an integer`, { field })
  }
  if (value < min || value > max) {
    throw new GatewayError('invalid_request', `the ${field} field must be between ${min} and ${max}`, { field })
  }
  return value
}

/** A boolean field. */
function requireBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new GatewayError('invalid_request', `the ${field} field must be a boolean`, { field })
  }
  return value
}

/** A non-empty string field. */
function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new GatewayError('invalid_request', `the ${field} field must be a non-empty string`, { field })
  }
  return value
}

/** A stop sequence, or up to four of them. */
function requireStop(value: unknown, field: string): string | readonly string[] {
  if (typeof value === 'string') {
    if (value.length === 0) {
      throw new GatewayError('invalid_request', `the ${field} field must not be an empty string`, { field })
    }
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > 4) {
      throw new GatewayError('invalid_request', `the ${field} field accepts at most 4 sequences`, { field })
    }
    return value.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length === 0) {
        throw new GatewayError('invalid_request', `the ${field}[${index}] must be a non-empty string`, { field, index })
      }
      return entry
    })
  }
  throw new GatewayError('invalid_request', `the ${field} field must be a string or an array of strings`, { field })
}

/** The tools the model may call. */
function requireTools(value: unknown, field: string): readonly ToolDefinition[] {
  if (!Array.isArray(value)) {
    throw new GatewayError('invalid_request', `the ${field} field must be an array`, { field })
  }
  return value.map((tool, index) => {
    const path = `${field}[${index}]`
    if (!isRecord(tool)) {
      throw new GatewayError('invalid_request', `${path} must be an object`, { field, index })
    }
    if (tool.type !== 'function') {
      throw new GatewayError('invalid_request', `${path}.type must be "function" — other tool types are not supported`, { field, index })
    }
    const fn = tool.function
    if (!isRecord(fn)) {
      throw new GatewayError('invalid_request', `${path}.function must be an object`, { field, index })
    }
    if (typeof fn.name !== 'string' || fn.name.length === 0) {
      throw new GatewayError('invalid_request', `${path}.function.name must be a non-empty string`, { field, index })
    }
    if (fn.description !== undefined && typeof fn.description !== 'string') {
      throw new GatewayError('invalid_request', `${path}.function.description must be a string`, { field, index })
    }
    if (fn.parameters !== undefined && !isRecord(fn.parameters)) {
      throw new GatewayError('invalid_request', `${path}.function.parameters must be an object`, { field, index })
    }
    if (fn.strict !== undefined && typeof fn.strict !== 'boolean') {
      throw new GatewayError('invalid_request', `${path}.function.strict must be a boolean`, { field, index })
    }
    return {
      type: 'function' as const,
      function: {
        name: fn.name,
        ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
        ...(isRecord(fn.parameters) ? { parameters: fn.parameters } : {}),
        ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
      },
    }
  })
}

/** How the model may choose a tool. */
function requireToolChoice(value: unknown, field: string): ToolChoice {
  if (value === 'auto' || value === 'none' || value === 'required') return value
  if (isRecord(value) && value.type === 'function') {
    const fn = value.function
    if (!isRecord(fn) || typeof fn.name !== 'string' || fn.name.length === 0) {
      throw new GatewayError('invalid_request', `the ${field}.function.name must be a non-empty string`, { field })
    }
    return { type: 'function', function: { name: fn.name } }
  }
  throw new GatewayError(
    'invalid_request',
    `the ${field} field must be "auto", "none", "required", or a function selection`,
    { field },
  )
}

/** The structured-output request. */
function requireResponseFormat(value: unknown, field: string): ResponseFormat {
  if (!isRecord(value)) {
    throw new GatewayError('invalid_request', `the ${field} field must be an object`, { field })
  }
  if (value.type === 'text') return { type: 'text' }
  if (value.type === 'json_object') return { type: 'json_object' }
  if (value.type === 'json_schema') {
    const schema = value.json_schema
    if (!isRecord(schema)) {
      throw new GatewayError('invalid_request', `the ${field}.json_schema field must be an object`, { field })
    }
    if (typeof schema.name !== 'string' || schema.name.length === 0) {
      throw new GatewayError('invalid_request', `the ${field}.json_schema.name must be a non-empty string`, { field })
    }
    if (schema.description !== undefined && typeof schema.description !== 'string') {
      throw new GatewayError('invalid_request', `the ${field}.json_schema.description must be a string`, { field })
    }
    if (schema.schema !== undefined && !isRecord(schema.schema)) {
      throw new GatewayError('invalid_request', `the ${field}.json_schema.schema must be an object`, { field })
    }
    if (schema.strict !== undefined && typeof schema.strict !== 'boolean') {
      throw new GatewayError('invalid_request', `the ${field}.json_schema.strict must be a boolean`, { field })
    }
    return {
      type: 'json_schema',
      json_schema: {
        name: schema.name,
        ...(typeof schema.description === 'string' ? { description: schema.description } : {}),
        ...(isRecord(schema.schema) ? { schema: schema.schema } : {}),
        ...(typeof schema.strict === 'boolean' ? { strict: schema.strict } : {}),
      },
    }
  }
  throw new GatewayError(
    'invalid_request',
    `the ${field}.type must be "text", "json_object", or "json_schema"`,
    { field },
  )
}

/** A JSON object, as opposed to an array or `null`. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
