// SPDX-License-Identifier: Apache-2.0
/**
 * `gen_ai.*` spans and the JSON exporter (D42).
 *
 * The runtime already records one {@link PhaseSpan} per plugin contribution —
 * including a contained failure's span, so a trace says what the counter
 * counted — but no production exporter consumed `spanSink`. This module is the
 * consumer: it turns the request the gateway actually served into one
 * structured span with the OpenTelemetry GenAI attributes, and
 * writes it as one NDJSON line.
 *
 * **No OpenTelemetry dependency.** D42 is explicit: the objects are structured
 * spans now, and an OTel adapter consumes the same objects later. The exporter
 * therefore owns the *shape*, not a vendor's SDK, and nothing on the request
 * path learns about a tracer.
 *
 * What the span carries that no instrumentation library could: `route_reason`
 * (why this model), `cache_layer` (which cache answered), and `cost` (what the
 * request was priced at). Those are the gateway's own decisions.
 */

import { createWriteStream, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { microsToUsdFloat } from '@aifudogs/gateway-core'
import type { GatewayRequest, Principal, TokenUsage } from '@aifudogs/gateway-core'
import { routeDecisionRecord } from '@aifudogs/gateway-plugin'
import type { PhaseSpan } from '@aifudogs/gateway-plugin'

/** The operation names the GenAI conventions define. */
export type GenAiOperation = 'chat' | 'embeddings'

/** The facts a request-level span is built from. */
export interface GenAiSpanFacts {
  /**
   * The trace id the request ran under, when one was recorded.
   *
   * Absent means the request carried no inbound trace: the span describes that
   * honestly instead of inventing an id from the request id (D2).
   */
  readonly traceId?: string
  /** The gateway request id, which is also the span id when no other is given. */
  readonly requestId: string
  /** When the request was admitted. */
  readonly startedAt: string
  /** Wall-clock duration in milliseconds. */
  readonly durationMs: number
  /** The requested model. */
  readonly model: string
  /** The resolved route, when one was. */
  readonly route?: { readonly model: string; readonly provider?: string; readonly reason?: string }
  /** The caller's chain. */
  readonly principal?: Principal
  /** The provider's usage block, when one arrived. */
  readonly usage?: TokenUsage
  /** Whether the response came from a provider cache. */
  readonly cacheLayer?: string
  /** The priced cost in micro-USD, when the `complete` phase priced it. */
  readonly costMicros?: number
  /** The rate-card version the cost was computed under. */
  readonly rateCardVersion?: string
  /** The policy bundle generation in force. */
  readonly policyVersion?: string
  /**
   * The chained `AuditRecord.hash` of the audit record for this request.
   *
   * The audit producer publishes the real hash to the request scope;
   * the HTTP layer passes it here. When no audit record was appended the field
   * is absent — no digest is invented from a trace id or a response hash.
   */
  readonly auditRecordHash?: string
  /** The provider's finish reason, when one arrived. */
  readonly finishReasons?: readonly string[]
  /** The request temperature, when the wire carried one. */
  readonly temperature?: number
  /** The request's max-token ceiling, when the wire carried one. */
  readonly maxTokens?: number
  /** How the request ended. */
  readonly outcome?: 'completed' | 'aborted' | 'guardrail' | 'error'
}

/** One structured span, in the shape an exporter (or an OTel adapter) consumes. */
export interface GenAiSpan {
  /** The span's name: `gen_ai.<operation>.chat`. */
  readonly name: string
  /** A server span: the gateway handled an inbound request. */
  readonly kind: 'server'
  /** The trace this span belongs to, when the request carried one. */
  readonly traceId?: string
  /** The span id. */
  readonly spanId: string
  /** When it started (ISO 8601). */
  readonly at: string
  /** Wall-clock duration. */
  readonly durationMs: number
  /** The attributes, keyed by the GenAI and `gateway.*` names. */
  readonly attributes: Readonly<Record<string, string | number | boolean>>
  /** The phase spans that contributed to it, when the caller supplies them. */
  readonly phases?: readonly PhaseSpan[]
}

/** A destination for spans. */
export interface SpanExporter {
  /**
   * Write one span.
   * @param span - the span.
   */
  export(span: GenAiSpan): void
  /** Flush and release; a file exporter closes its stream. */
  close(): Promise<void>
}

/** The default operation a request span names. */
const DEFAULT_OPERATION: GenAiOperation = 'chat'

/** Build the `gen_ai.*` attribute set. */
function attributesOf(facts: GenAiSpanFacts, operation: GenAiOperation): Record<string, string | number | boolean> {
  const attributes: Record<string, string | number | boolean> = {
    'gen_ai.operation.name': operation,
    'gen_ai.request.model': facts.model,
  }
  if (facts.route?.provider !== undefined) attributes['gen_ai.system'] = facts.route.provider
  if (facts.route?.model !== undefined) attributes['gen_ai.response.model'] = facts.route.model
  if (facts.usage?.inputTokens !== undefined) attributes['gen_ai.usage.input_tokens'] = facts.usage.inputTokens
  if (facts.usage?.outputTokens !== undefined) attributes['gen_ai.usage.output_tokens'] = facts.usage.outputTokens
  if (facts.usage?.cacheReadTokens !== undefined) attributes['gen_ai.usage.cached_tokens'] = facts.usage.cacheReadTokens
  if (facts.usage?.reasoningTokens !== undefined) attributes['gen_ai.usage.reasoning_tokens'] = facts.usage.reasoningTokens
  if (facts.temperature !== undefined) attributes['gen_ai.request.temperature'] = facts.temperature
  if (facts.maxTokens !== undefined) attributes['gen_ai.request.max_tokens'] = facts.maxTokens
  if (facts.finishReasons !== undefined && facts.finishReasons.length > 0) {
    attributes['gen_ai.response.finish_reasons'] = facts.finishReasons.join(',')
  }
  if (facts.route?.reason !== undefined) attributes['gateway.route_reason'] = facts.route.reason
  if (facts.cacheLayer !== undefined) {
    attributes['gateway.cache_layer'] = facts.cacheLayer
    attributes['gateway.cache_hit'] = facts.cacheLayer !== 'none'
  }
  if (facts.costMicros !== undefined) {
    // The exact integer is the audit figure; the USD float is the dashboard
    // figure. Both, because neither can be derived from the other losslessly.
    attributes['gateway.cost_micros'] = facts.costMicros
    attributes['gateway.cost'] = microsToUsdFloat(facts.costMicros)
  }
  if (facts.rateCardVersion !== undefined) attributes['gateway.rate_card_version'] = facts.rateCardVersion
  if (facts.policyVersion !== undefined) attributes['gateway.policy_version'] = facts.policyVersion
  // A span joins to exactly one chained audit record by the record's own hash.
  // Absent means no record was appended — never a stand-in value.
  if (facts.auditRecordHash !== undefined && facts.auditRecordHash.length > 0) {
    attributes['gateway.audit_record_hash'] = facts.auditRecordHash
  }
  if (facts.principal !== undefined) {
    attributes['gateway.tenant'] = facts.principal.tenant
    // D81: the span names the ONE node the request was attributed to.
    if (facts.principal.orgUnitId !== undefined) attributes['gateway.org_unit'] = facts.principal.orgUnitId
    if (facts.principal.organization !== undefined) attributes['gateway.organization'] = facts.principal.organization
  }
  if (facts.outcome !== undefined) attributes['gateway.outcome'] = facts.outcome
  return attributes
}

/**
 * Build one request-level span.
 *
 * `spanId` is the request id: it is already the correlation id the client
 * echoes and the ledger stores, so a trace joins to an access log row without
 * a second mapping.
 * @param facts - what the request did.
 * @param operation - the GenAI operation; `chat` when omitted.
 * @returns the span.
 */
export function buildGenAiSpan(facts: GenAiSpanFacts, operation: GenAiOperation = DEFAULT_OPERATION): GenAiSpan {
  return {
    name: `gen_ai.${operation}.${facts.route?.provider ?? 'gateway'}`,
    kind: 'server',
    ...(facts.traceId === undefined ? {} : { traceId: facts.traceId }),
    spanId: facts.requestId,
    at: facts.startedAt,
    durationMs: facts.durationMs,
    attributes: attributesOf(facts, operation),
  }
}

/**
 * Build a request-level span from the canonical request and the settle facts.
 * @param request - the request the gateway served.
 * @param facts - the span facts.
 * @returns the span, or `undefined` when the request never had a model.
 */
export function spanOfRequest(request: GatewayRequest, facts: GenAiSpanFacts): GenAiSpan {
  // The span's route attributes are the declared subset of the one route
  // projection — served model, provider and reason; region and upstream stay
  // in the audit record where they already appear.
  const route = routeDecisionRecord(request.route === undefined ? {} : { route: request.route })
  return buildGenAiSpan({
    ...facts,
    model: request.model,
    ...(route.servedModel === undefined
      ? {}
      : {
        route: {
          model: route.servedModel,
          ...(route.provider !== undefined ? { provider: route.provider } : {}),
          ...(route.routeReason !== undefined ? { reason: route.routeReason } : {}),
        },
      }),
    ...(request.usage === undefined ? {} : { usage: request.usage }),
  })
}

/** Where the JSON exporter writes. */
export interface JsonlSpanExporterOptions {
  /**
   * The NDJSON file. When omitted, spans go to `write` instead.
   *
   * The file is opened in append mode: a restart continues the trace log
   * rather than truncating the evidence of the previous run.
   */
  readonly path?: string
  /** The line writer, for a deployment that ships spans to a collector. */
  readonly write?: (line: string) => void
}

/**
 * One JSON object per line, one span per object.
 *
 * NDJSON is the same shape the audit chain uses, so an operator has one
 * tail/filter/rotate habit rather than two. A line is written in a single
 * call, so an interleaved writer cannot split a record.
 */
export class JsonlSpanExporter implements SpanExporter {
  private readonly write: (line: string) => void
  private readonly stream: NodeJS.WritableStream | undefined
  private closed = false

  constructor(options: JsonlSpanExporterOptions = {}) {
    if (options.write !== undefined) {
      this.write = options.write
      this.stream = undefined
      return
    }
    const path = options.path ?? 'data/spans.jsonl'
    mkdirSync(dirname(path), { recursive: true })
    const stream = createWriteStream(path, { flags: 'a' })
    this.stream = stream
    this.write = (line) => {
      stream.write(line)
    }
  }

  /** Write one request span. A failed write is the caller's to observe via `close`. */
  export(span: GenAiSpan): void {
    this.write(`${JSON.stringify({ record: 'request', ...span })}\n`)
  }

  /**
   * Write one runtime phase span.
   *
   * The runtime's `spanSink` reports every contribution — including a
   * contained failure's — and the phase row carries the same `requestId` as
   * the request span, so one trace id reconstructs the path.
   * @param span - the phase span.
   */
  exportPhase(span: PhaseSpan): void {
    this.write(`${JSON.stringify({ record: 'phase', ...span })}\n`)
  }

  /** Flush and close the file, when one was opened. */
  async close(): Promise<void> {
    if (this.stream === undefined || this.closed) return
    this.closed = true
    await new Promise<void>((resolve, reject) => {
      this.stream!.once('error', reject)
      this.stream!.end(resolve)
    })
  }
}

/**
 * An exporter that keeps spans in memory. Tests assert on it; a long-lived
 * deployment must not use it, because it grows without bound.
 * @param limit - how many spans to retain; the oldest are dropped past it.
 * @returns the exporter and its buffer.
 */
/** The in-memory exporter, with what it kept. */
export interface MemorySpanExporter extends SpanExporter {
  /** The request spans, oldest first. */
  readonly spans: GenAiSpan[]
  /** The phase spans, oldest first. */
  readonly phases: PhaseSpan[]
  /** Record one phase span. */
  exportPhase(span: PhaseSpan): void
}

export function createMemorySpanExporter(limit = 1_000): MemorySpanExporter {
  const spans: GenAiSpan[] = []
  const phases: PhaseSpan[] = []
  return {
    spans,
    phases,
    export(span: GenAiSpan): void {
      spans.push(span)
      if (spans.length > limit) spans.shift()
    },
    exportPhase(span: PhaseSpan): void {
      phases.push(span)
      if (phases.length > limit) phases.shift()
    },
    close(): Promise<void> {
      return Promise.resolve()
    },
  }
}
