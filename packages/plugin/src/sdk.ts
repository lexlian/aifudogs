// SPDX-License-Identifier: Apache-2.0
/**
 * The public plugin SDK.
 *
 * A third party writes a plugin against this subpath, not against the gateway's
 * internals: `definePlugin` and the hook types, a dependency-free config
 * schema helper, and a local runner that executes the plugin through the real
 * runtime so its ordering, failure policy, and chunk contributions can be
 * tested before it is installed.
 *
 * This is a **subpath** of the runtime package rather than a separate package:
 * it imports no workspace package the runtime does not already depend on, and
 * an independent package added a second tsconfig/build target for 223 lines of
 * facade. The curated export list below is the boundary — do not re-export the
 * runtime's whole surface from here (it carries `Context`, state, marshalling
 * and admission internals).
 */

import { Context } from '@aifudogs/cordis'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import {
  ABORT_CONTROLLER_KEY,
  ChunkAbort,
  PHASES,
  abortReasonOf,
  abortRequest,
  attachAbortController,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  GatewayRuntime,
  requestAbortSignal,
  runChunkWaterfall,
} from './index.ts'
import type {
  Awaitable,
  ChunkInspector,
  ChunkVerdict,
  Degradation,
  FailurePolicy,
  GatewayPlugin,
  HookHandler,
  HookOptions,
  HookRegistry,
  Phase,
  PhaseSpan,
  PluginErrorReport,
  RequestScope,
} from './index.ts'

export {
  ABORT_CONTROLLER_KEY,
  ChunkAbort,
  PHASES,
  abortReasonOf,
  abortRequest,
  attachAbortController,
  createMemoryErrorSink,
  createRequestScope,
  definePlugin,
  requestAbortSignal,
  runChunkWaterfall,
}
export type {
  Awaitable,
  ChunkInspector,
  ChunkVerdict,
  Degradation,
  GatewayPlugin,
  HookHandler,
  HookOptions,
  HookRegistry,
  Phase,
  PhaseSpan,
  PluginErrorReport,
  FailurePolicy,
  RequestScope,
}

/** A JSON-schema-shaped config description, deliberately small. */
export interface ConfigSchema {
  /** The value type. */
  readonly type: 'object' | 'string' | 'number' | 'boolean' | 'array'
  /** The fields, for an object. */
  readonly properties?: Readonly<Record<string, ConfigSchema>>
  /** The required field names, for an object. */
  readonly required?: readonly string[]
  /** The allowed values, for a string or number. */
  readonly enum?: readonly (string | number)[]
  /** A human description used in validation messages. */
  readonly description?: string
  /** The default applied when the field is absent. */
  readonly default?: unknown
}

/** The result of validating a config. */
export interface ConfigValidation<T = unknown> {
  /** Whether the config is valid. */
  readonly ok: boolean
  /** The value, with defaults applied. */
  readonly value?: T
  /** The human-readable problems. */
  readonly errors: readonly string[]
}

/** Check one value against a schema. */
function validate(value: unknown, schema: ConfigSchema, path: string, errors: string[]): unknown {
  if (value === undefined) {
    if (schema.default !== undefined) return schema.default
    errors.push(`${path} is required`)
    return undefined
  }
  const type = Array.isArray(value) ? 'array' : typeof value
  if (schema.type === 'number' ? type !== 'number' : type !== schema.type) {
    errors.push(`${path} must be a ${schema.type}, got ${type}`)
    return value
  }
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number)) {
    errors.push(`${path} must be one of ${schema.enum.join(', ')}`)
    return value
  }
  if (schema.type === 'object' && schema.properties !== undefined) {
    const object = value as Record<string, unknown>
    const result: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(schema.properties)) {
      const validated = validate(object[key], field, `${path}.${key}`, errors)
      if (validated !== undefined) result[key] = validated
    }
    for (const key of Object.keys(object)) {
      if (schema.properties[key] === undefined) errors.push(`${path}.${key} is not a known setting`)
    }
    return result
  }
  return value
}

/**
 * Define a config schema.
 * @param schema - the schema.
 * @returns the schema, for documentation.
 */
export function defineConfigSchema(schema: ConfigSchema): ConfigSchema {
  return schema
}

/**
 * Validate a plugin config against a schema.
 * @param schema - the schema.
 * @param config - the candidate config.
 * @returns the result, with defaults applied.
 */
export function validateConfig<T = unknown>(schema: ConfigSchema, config: unknown): ConfigValidation<T> {
  const errors: string[] = []
  const value = validate(config, schema, 'config', errors)
  return errors.length === 0
    ? { ok: true, value: value as T, errors }
    : { ok: false, errors }
}

/** The options the local runner accepts. */
export interface DevRunnerOptions {
  /** The request to run; a synthetic one is used when omitted. */
  readonly request?: Partial<GatewayRequest>
  /** The chunks to pass through the plugin's chunk inspectors. */
  readonly chunks?: readonly StreamChunk[]
}

/** The local runner's report. */
export interface DevRunResult {
  /** Every phase span, in execution order. */
  readonly spans: readonly PhaseSpan[]
  /** Every contained failure. */
  readonly errors: readonly PluginErrorReport[]
  /** Every degradation recorded on the request. */
  readonly degradations: readonly Degradation[]
  /** The chunks after inspection. */
  readonly chunks: readonly StreamChunk[]
  /** The request's final metadata. */
  readonly metadata: ReadonlyMap<string, unknown>
}

/**
 * Run a plugin through the real runtime, locally.
 *
 * This is the "third party can write and test a plugin against the published
 * types" acceptance: the runner uses `GatewayRuntime`, the phase ordering, the
 * failure policy, and the chunk waterfall — not a mock of them.
 * @param plugin - the plugin.
 * @param options - the request and chunks.
 * @returns the run report.
 */
export async function runPlugin(plugin: GatewayPlugin, options: DevRunnerOptions = {}): Promise<DevRunResult> {
  const ctx = new Context()
  const spans: PhaseSpan[] = []
  const errors: PluginErrorReport[] = []
  const runtime = new GatewayRuntime(ctx, {
    errorSink: { report: (report) => { errors.push(report) } },
    spanSink: (span) => { spans.push(span) },
  })
  runtime.use(plugin)
  await runtime.ready()

  const request: GatewayRequest = {
    requestId: 'dev-request',
    model: 'dev-model',
    messages: [{ role: 'user', content: 'hello' }],
    stream: false,
    metadata: new Map(),
    ...options.request,
  }
  // An `auth` plugin runs at admission, before the scope exists (D29); the
  // runner admits first, then mints the scope the other phases run in.
  const admission = await runtime.admit({
    requestId: request.requestId,
    headers: {},
    clientAddress: '127.0.0.1',
    trusted: true,
    listener: 'data',
  })
  const principal = admission.ok
    ? admission.principal
    : { tenant: 'dev', principalId: 'dev-runner', roles: [] as const }
  const handle = await createRequestScope(ctx, {
    requestId: request.requestId,
    tenant: principal.tenant,
    principal,
    carry: admission.state,
  })
  try {
    await runtime.run(handle.scope, request)
    const chunks = options.chunks === undefined
      ? []
      : await collect(runChunkWaterfall(asIterable(options.chunks), runtime.inspectorsForRequest().map(entry => entry.inspector), handle.scope))
    return {
      spans,
      errors,
      degradations: handle.scope.degradations,
      chunks,
      metadata: request.metadata,
    }
  } finally {
    await handle.dispose()
  }
}

/** Collect an async iterable. */
async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

/** Turn an array into an async iterable. */
async function* asIterable<T>(values: readonly T[]): AsyncIterable<T> {
  for (const value of values) yield value
}
