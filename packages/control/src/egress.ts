// SPDX-License-Identifier: Apache-2.0
/**
 * Egress-result search ("Egress results" screen).
 *
 * The content guardrail records one decision per served request on the data
 * plane's audit chain. This module is the reader the console's search screen
 * calls: it filters that chain by decision, credential, model, rule, surface
 * and time, and projects the evidence the table renders. The detail read adds
 * the raw record (phase path, hashes, and the input text when the deployment
 * chose `full_payload`).
 *
 * **No index.** The chain is the evidence; a search index would be a second
 * copy that can drift from it and a place an attacker could hide a change. The
 * walk streams the chain and keeps only the newest `limit + offset` matches, so
 * memory is bounded by the page, not the ledger. `scanned` is returned with
 * every page so a broad query's cost is visible to the operator.
 *
 * **Tenant isolation.** A record belongs to the organization on the event, and
 * a query is answered for the caller's organization only. The filter runs
 * before a record is projected, so another tenant's row is not counted in
 * `matched` either.
 */

import { GatewayError } from '@aifudogs/gateway-core'
import type { AuditOutcome, AuditRecord } from '@aifudogs/gateway-audit'
import type {
  GuardrailDecisionRecord,
  GuardrailHit,
  GuardrailLayer,
  GuardrailSurface,
} from '@aifudogs/gateway-plugin'

/** The reader's view of one audit chain. */
export interface EgressChainSource {
  /** The chain's stable id, echoed in every response. */
  readonly chainId: string
  /** The records in ledger order. Streamed, so a file chain is not materialised. */
  records(): AsyncIterable<AuditRecord>
}

/** How the decision is described on the screen. */
export type EgressStatus = 'blocked' | 'revised' | 'monitored' | 'clean'

/** The statuses a query may name. */
export const EGRESS_STATUSES: readonly EgressStatus[] = ['blocked', 'revised', 'monitored', 'clean']

/** The largest page a caller may ask for. */
export const EGRESS_MAX_LIMIT = 200
/** The largest offset a caller may page to. */
export const EGRESS_MAX_OFFSET = 10_000
/** The longest free-text query accepted. */
export const EGRESS_MAX_QUERY = 200

/** A normalized egress query. All members are optional except the page. */
export interface EgressQuery {
  /** Free text; every whitespace-separated term must match one field. */
  readonly q?: string
  /** The statuses to include; absent means every status. */
  readonly status?: readonly EgressStatus[]
  /** Inclusive lower bound on the record instant, normalized ISO 8601. */
  readonly since?: string
  /** Exclusive upper bound on the record instant, normalized ISO 8601. */
  readonly until?: string
  /** The credential id, or the request actor when no key id was recorded. */
  readonly key?: string
  /** The requested or the served model. */
  readonly model?: string
  /** A rule id in the decision or in one of its hits. */
  readonly rule?: string
  /** The surface that produced the decision or a hit. */
  readonly surface?: GuardrailSurface
  /** Only decisions where a detector could not be evaluated. */
  readonly degraded?: boolean
  /** Page size, 1..{@link EGRESS_MAX_LIMIT}; defaults to 50. */
  readonly limit: number
  /** Rows to skip, newest first. */
  readonly offset: number
}

/** One row of the results table, plus the evidence it carries. */
export interface EgressEntry {
  /** The record's 1-based position in the chain. */
  readonly seq: number
  /** When the record was appended, ISO 8601. */
  readonly at: string
  /** The gateway request id. */
  readonly requestId: string
  /** The trace id, when the HTTP layer recorded one. */
  readonly traceId?: string
  /** The principal, key id, or tenant the event names. */
  readonly actor: string
  /** The credential, when the event recorded it. */
  readonly keyId?: string
  /** The operation, e.g. `chat:complete`. */
  readonly operation: string
  /** The request outcome the audit phase settled. */
  readonly outcome?: AuditOutcome
  /** The model the caller asked for. */
  readonly model?: string
  /** The model that actually served the request. */
  readonly servedModel?: string
  /** The provider that served it. */
  readonly provider?: string
  /** The residency region the target declared. */
  readonly region?: string
  /** The derived tri-state (plus `revised`) the screen filters on. */
  readonly status: EgressStatus
  /** The decision, including its hits. */
  readonly guardrail: GuardrailDecisionRecord
  /** The policy decision that accompanied the request. */
  readonly policy?: {
    readonly dataClass?: string
    readonly rule?: string
    readonly reason?: string
  }
  /** The tool calls the request made, when it made any. */
  readonly toolCalls?: {
    readonly completed: boolean
    readonly names: readonly string[]
  }
  /** The priced cost, when the row was priced. */
  readonly costMicros?: number
  /** The response length, when a response was recorded. */
  readonly responseChars?: number
  /** The input digest, recorded in every audit mode. */
  readonly inputHash?: string
  /** Whether the detail read can return the input text. */
  readonly hasInput: boolean
}

/** One page of results. */
export interface EgressPage {
  /** The chain the page was read from. */
  readonly chainId: string
  /** The newest matching rows, in descending chain order. */
  readonly entries: readonly EgressEntry[]
  /** How many egress records matched before paging. */
  readonly matched: number
  /** How many records the walk read, including other tenants' and non-egress rows. */
  readonly scanned: number
  /** The page size that was applied. */
  readonly limit: number
  /** The offset that was applied. */
  readonly offset: number
  /** Whether rows beyond this page match the query. */
  readonly more: boolean
}

/** One decision and the record that carries it. */
export interface EgressDetail {
  /** The chain the record was read from. */
  readonly chainId: string
  /** The typed summary, for rendering without re-parsing the raw JSON. */
  readonly entry: EgressEntry
  /** The raw record: phase path, hashes, and the text when it was retained. */
  readonly record: AuditRecord
}

/** Narrow one value to a record object. */
function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Narrow one value to a string. */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Narrow one value to a surface. */
function surfaceOf(value: unknown): GuardrailSurface | undefined {
  return value === 'egressGuard' || value === 'streamChunk' ? value : undefined
}

/** Narrow one value to a layer. */
function layerOf(value: unknown): GuardrailLayer | undefined {
  return value === 1 || value === 2 || value === 3 ? value : undefined
}

/** Narrow one hit from an untyped metadata document. */
function hitOf(value: unknown): GuardrailHit | undefined {
  const hit = recordOf(value)
  if (hit === undefined) return undefined
  const ruleId = stringOf(hit['ruleId'])
  const category = stringOf(hit['category'])
  const surface = surfaceOf(hit['surface'])
  const layer = layerOf(hit['layer'])
  const matches = hit['matches']
  if (
    ruleId === undefined || category === undefined || surface === undefined ||
    layer === undefined || typeof matches !== 'number' || !Number.isFinite(matches)
  ) {
    return undefined
  }
  const channel = hit['channel']
  return {
    ruleId,
    category,
    surface,
    layer,
    matches,
    ...(channel === 'text' || channel === 'reasoning' || channel === 'tool-call' ? { channel } : {}),
  }
}

/**
 * Read the guardrail decision off a record.
 *
 * The audit record's metadata is a stored JSON document; this is the one place
 * the search trusts its shape. A malformed section is treated as no egress
 * decision rather than as a clean one: a record that cannot be read is not
 * evidence of compliance.
 * @param record - one audit record.
 * @returns the decision, or `undefined` when the record carries none.
 */
export function guardrailOf(record: AuditRecord): GuardrailDecisionRecord | undefined {
  const metadata = recordOf(record.event.metadata)
  const guardrail = recordOf(metadata?.['guardrail'])
  if (guardrail === undefined) return undefined

  const mode = guardrail['mode']
  const action = guardrail['action']
  const surface = surfaceOf(guardrail['surface'])
  const layer = layerOf(guardrail['layer'])
  const ruleIds = guardrail['ruleIds']
  if (
    (mode !== 'monitor' && mode !== 'revise' && mode !== 'block' && mode !== 'off') ||
    (action !== 'allow' && action !== 'revise' && action !== 'block') ||
    surface === undefined || layer === undefined ||
    !Array.isArray(ruleIds) || !ruleIds.every(entry => typeof entry === 'string')
  ) {
    return undefined
  }

  const hits = Array.isArray(guardrail['hits'])
    ? guardrail['hits'].flatMap((entry) => {
      const hit = hitOf(entry)
      return hit === undefined ? [] : [hit]
    })
    : []
  const redactions = guardrail['redactions']
  const policyVersion = guardrail['policyVersion']
  return {
    mode,
    action,
    surface,
    layer,
    ruleIds: ruleIds as string[],
    hits,
    redactions: typeof redactions === 'number' && Number.isFinite(redactions) ? redactions : 0,
    policyVersion: typeof policyVersion === 'string' ? policyVersion : '',
    // The record's own field is the contract; a legacy row that lacks it
    // still reads correctly from the action.
    terminated: guardrail['terminated'] === true || action === 'block',
    ...(guardrail['degraded'] === true ? { degraded: true } : {}),
  }
}

/**
 * Derive the status the screen filters on.
 * @param guardrail - the decision.
 * @returns `blocked`, `revised`, `monitored`, or `clean`.
 */
export function egressStatusOf(guardrail: GuardrailDecisionRecord): EgressStatus {
  if (guardrail.action === 'block') return 'blocked'
  if (guardrail.action === 'revise') return 'revised'
  return guardrail.ruleIds.length > 0 ? 'monitored' : 'clean'
}

/** Project one record into a result row. */
function entryOf(record: AuditRecord): EgressEntry | undefined {
  const guardrail = guardrailOf(record)
  if (guardrail === undefined) return undefined
  const event = record.event
  const metadata = recordOf(event.metadata) ?? {}
  const policyRule = stringOf(metadata['policyRule'])
  const policyReason = stringOf(metadata['policyReason'])
  const dataClass = stringOf(metadata['dataClass'])
  const toolCalls = recordOf(metadata['toolCalls'])
  const toolNames = toolCalls?.['names']
  const costMicros = metadata['costMicros']
  const responseChars = metadata['responseChars']
  const outcome = event.outcome
  const traceId = stringOf(event.traceId)
  const keyId = stringOf(metadata['keyId'])
  const model = stringOf(event.target)
  const servedModel = stringOf(metadata['servedModel'])
  const provider = stringOf(metadata['provider'])
  const region = stringOf(metadata['region'])
  const inputHash = stringOf(event.inputHash)
  return {
    seq: record.seq,
    at: record.at,
    requestId: event.requestId ?? '',
    ...(traceId === undefined ? {} : { traceId }),
    actor: event.actor,
    ...(keyId === undefined ? {} : { keyId }),
    operation: event.action,
    ...(outcome === 'allow' || outcome === 'deny' || outcome === 'error' ? { outcome } : {}),
    ...(model === undefined ? {} : { model }),
    ...(servedModel === undefined ? {} : { servedModel }),
    ...(provider === undefined ? {} : { provider }),
    ...(region === undefined ? {} : { region }),
    status: egressStatusOf(guardrail),
    guardrail,
    ...(policyRule === undefined && policyReason === undefined && dataClass === undefined
      ? {}
      : {
        policy: {
          ...(dataClass === undefined ? {} : { dataClass }),
          ...(policyRule === undefined ? {} : { rule: policyRule }),
          ...(policyReason === undefined ? {} : { reason: policyReason }),
        },
      }),
    ...(toolCalls === undefined || !Array.isArray(toolNames)
      ? {}
      : {
        toolCalls: {
          completed: toolCalls['completed'] === true,
          names: toolNames.filter((name): name is string => typeof name === 'string'),
        },
      }),
    ...(typeof costMicros === 'number' && Number.isFinite(costMicros) ? { costMicros } : {}),
    ...(typeof responseChars === 'number' && Number.isFinite(responseChars) ? { responseChars } : {}),
    ...(inputHash === undefined ? {} : { inputHash }),
    hasInput: typeof event.input === 'string',
  }
}

/** The text fields a free-text term may match. */
function searchableOf(entry: EgressEntry, record: AuditRecord): readonly string[] {
  const metadata = recordOf(record.event.metadata) ?? {}
  const policy = entry.policy ?? {}
  const fields = [
    entry.requestId,
    entry.traceId ?? '',
    entry.actor,
    entry.keyId ?? '',
    entry.operation,
    entry.outcome ?? '',
    entry.model ?? '',
    entry.servedModel ?? '',
    entry.provider ?? '',
    entry.region ?? '',
    entry.guardrail.policyVersion,
    policy.dataClass ?? '',
    policy.rule ?? '',
    policy.reason ?? '',
    ...entry.guardrail.ruleIds,
    ...entry.guardrail.hits.flatMap(hit => [hit.ruleId, hit.category]),
    ...(entry.toolCalls?.names ?? []),
    stringOf(metadata['routeReason']) ?? '',
    // The prompt and the response are retained only in `full_payload`. When
    // the mode is `metadata_only` these are absent, and the query cannot match
    // text the deployment did not keep.
    record.event.input ?? '',
    record.event.output ?? '',
  ]
  return fields.filter(field => field.length > 0).map(field => field.toLowerCase())
}

/** Whether one record matches a normalized query. */
function matchesQuery(entry: EgressEntry, record: AuditRecord, query: EgressQuery): boolean {
  if (query.status !== undefined && !query.status.includes(entry.status)) return false
  if (query.degraded === true && entry.guardrail.degraded !== true) return false
  if (query.key !== undefined && entry.keyId !== query.key && entry.actor !== query.key) return false
  if (query.model !== undefined && entry.model !== query.model && entry.servedModel !== query.model) return false
  if (query.rule !== undefined && !entry.guardrail.ruleIds.includes(query.rule)) return false
  if (
    query.surface !== undefined &&
    entry.guardrail.surface !== query.surface &&
    !entry.guardrail.hits.some(hit => hit.surface === query.surface)
  ) {
    return false
  }
  if (query.since !== undefined && record.at < query.since) return false
  if (query.until !== undefined && record.at >= query.until) return false
  if (query.q !== undefined) {
    const terms = query.q.toLowerCase().split(/\s+/).filter(term => term.length > 0)
    if (terms.length > 0) {
      const fields = searchableOf(entry, record)
      if (!terms.every(term => fields.some(field => field.includes(term)))) return false
    }
  }
  return true
}

/**
 * Stream a chain and return the newest page of egress decisions.
 *
 * The walk reads every record (there is no index) and keeps a bounded window of
 * the newest matches. A record is projected only after its tenant and egress
 * shape are confirmed, so another tenant's payload is never materialised.
 * @param source - the chain to read.
 * @param query - the normalized query.
 * @param tenant - the caller's organization.
 * @returns the page.
 */
export async function searchEgress(
  source: EgressChainSource,
  query: EgressQuery,
  tenant: string,
): Promise<EgressPage> {
  const window = query.limit + query.offset
  const kept: EgressEntry[] = []
  let matched = 0
  let scanned = 0
  for await (const record of source.records()) {
    scanned += 1
    if (record.event.orgId !== tenant) continue
    const entry = entryOf(record)
    if (entry === undefined) continue
    if (!matchesQuery(entry, record, query)) continue
    matched += 1
    kept.push(entry)
    // Keep the newest `limit + offset`; the rest of the window is what paging
    // skips, so a large offset costs memory, not the whole ledger.
    if (kept.length > window) kept.shift()
  }
  const end = Math.max(0, kept.length - query.offset)
  const start = Math.max(0, end - query.limit)
  return {
    chainId: source.chainId,
    entries: kept.slice(start, end).reverse(),
    matched,
    scanned,
    limit: query.limit,
    offset: query.offset,
    more: matched > query.offset + Math.max(0, end - start),
  }
}

/**
 * Read one record by chain position.
 * @param source - the chain to read.
 * @param tenant - the caller's organization.
 * @param seq - the record's 1-based position.
 * @returns the detail, or `undefined` when the record is not an egress result
 * for this tenant.
 */
export async function readEgress(
  source: EgressChainSource,
  tenant: string,
  seq: number,
): Promise<EgressDetail | undefined> {
  for await (const record of source.records()) {
    if (record.seq !== seq) continue
    if (record.event.orgId !== tenant) return undefined
    const entry = entryOf(record)
    return entry === undefined ? undefined : { chainId: source.chainId, entry, record }
  }
  return undefined
}

/** Normalize an instant; a malformed one is a 400, not a guess. */
function instantOf(value: string, field: string): string {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) {
    throw new GatewayError('invalid_request', `${field} must be an ISO 8601 instant`, { field })
  }
  return new Date(parsed).toISOString()
}

/** Parse an integer query parameter within a range. */
function integerOf(raw: string | undefined, field: string, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.length === 0) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new GatewayError('invalid_request', `${field} must be an integer from ${min} to ${max}`, { field })
  }
  return value
}

/**
 * Parse and validate the route's query parameters.
 * @param raw - the decoded query string.
 * @returns the normalized query.
 * @throws {GatewayError} `invalid_request` for any value the search cannot honour.
 */
export function parseEgressQuery(raw: Readonly<Record<string, string>>): EgressQuery {
  const nonEmpty = (value: string | undefined): string | undefined => {
    const trimmed = value?.trim()
    return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
  }

  const q = nonEmpty(raw['q'])
  if (q !== undefined && q.length > EGRESS_MAX_QUERY) {
    throw new GatewayError('invalid_request', `q must be at most ${EGRESS_MAX_QUERY} characters`, { field: 'q' })
  }

  let status: EgressStatus[] | undefined
  const rawStatus = nonEmpty(raw['status'])
  if (rawStatus !== undefined) {
    const named = rawStatus.split(',').map(token => token.trim()).filter(token => token.length > 0)
    for (const token of named) {
      if (!EGRESS_STATUSES.includes(token as EgressStatus)) {
        throw new GatewayError(
          'invalid_request',
          `status must name blocked, revised, monitored or clean (received "${token}")`,
          { field: 'status' },
        )
      }
    }
    status = [...new Set(named)] as EgressStatus[]
    if (status.length === 0) status = undefined
  }

  const since = nonEmpty(raw['since'])
  const until = nonEmpty(raw['until'])
  const normalizedSince = since === undefined ? undefined : instantOf(since, 'since')
  const normalizedUntil = until === undefined ? undefined : instantOf(until, 'until')
  if (normalizedSince !== undefined && normalizedUntil !== undefined && normalizedSince > normalizedUntil) {
    throw new GatewayError('invalid_request', 'since must not be later than until', { field: 'since' })
  }

  let surface: GuardrailSurface | undefined
  const rawSurface = nonEmpty(raw['surface'])
  if (rawSurface !== undefined) {
    surface = surfaceOf(rawSurface)
    if (surface === undefined) {
      throw new GatewayError('invalid_request', 'surface must be egressGuard or streamChunk', { field: 'surface' })
    }
  }

  let degraded: boolean | undefined
  const rawDegraded = nonEmpty(raw['degraded'])
  if (rawDegraded !== undefined) {
    if (rawDegraded === 'true' || rawDegraded === '1') degraded = true
    else if (rawDegraded !== 'false' && rawDegraded !== '0') {
      throw new GatewayError('invalid_request', 'degraded must be true or false', { field: 'degraded' })
    }
  }

  return {
    ...(q === undefined ? {} : { q }),
    ...(status === undefined ? {} : { status }),
    ...(normalizedSince === undefined ? {} : { since: normalizedSince }),
    ...(normalizedUntil === undefined ? {} : { until: normalizedUntil }),
    ...(nonEmpty(raw['key']) === undefined ? {} : { key: nonEmpty(raw['key'])! }),
    ...(nonEmpty(raw['model']) === undefined ? {} : { model: nonEmpty(raw['model'])! }),
    ...(nonEmpty(raw['rule']) === undefined ? {} : { rule: nonEmpty(raw['rule'])! }),
    ...(surface === undefined ? {} : { surface }),
    ...(degraded === undefined ? {} : { degraded }),
    limit: integerOf(raw['limit'], 'limit', 50, 1, EGRESS_MAX_LIMIT),
    offset: integerOf(raw['offset'], 'offset', 0, 0, EGRESS_MAX_OFFSET),
  }
}
