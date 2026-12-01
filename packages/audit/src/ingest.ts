// SPDX-License-Identifier: Apache-2.0
/**
 * External record ingest port.
 *
 * There is no Higress / CMR / APIG ingest in this repository: the audit chain
 * is otherwise built only in-process by the `audit.chain` plugin. This module
 * defines the *port* an external gateway adapter would plug into — the seam
 * that turns a normalized external decision record into an {@link AuditEvent}
 * appended to an {@link AuditChain}. It deliberately ships **no adapter**; a
 * concrete source system is a separate, later decision.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CLAIM BOUNDARY — degrade visibly, never silently
 * ─────────────────────────────────────────────────────────────────────────────
 * An evidence pack that carries events produced here attests to exactly two
 * things: (a) **what we ingested** — the fields we accepted from the external
 * source, preserved verbatim under the `external` metadata namespace — and
 * (b) **the evidence we derived** — the hashes, chain links and provenance we
 * computed ourselves. It NEVER attests to the external gateway's *internal
 * integrity*. We did not produce these records, we cannot vouch that the
 * source recorded them faithfully, and we do not fabricate a hash chain over
 * them as though we had. Every mapped event therefore carries a mandatory
 * provenance marker stating that it was INGESTED and NOT produced by this
 * gateway, together with the source system id and an ingest timestamp. An
 * adapter may extend this port; it must not erase that boundary.
 *
 * Fail-closed: a malformed record is refused with a machine-readable reason
 * (see {@link ExternalRecordRejection}) rather than silently skipped. Ingests
 * are atomic — the whole batch validates before any record is appended.
 */

import type { AuditChain } from './chain.ts'
import type { AuditEvent, AuditMode, AuditOutcome } from './mode.ts'

/** Default metadata namespace holding the untouched external record. */
export const EXTERNAL_METADATA_NAMESPACE = 'external'

/** Default event type. Distinct from the native `inference.request` type. */
export const EXTERNAL_INGEST_EVENT_TYPE = 'external.ingest'

/** Key under the namespace where our own provenance marker lives. */
export const EXTERNAL_PROVENANCE_KEY = 'provenance'

/** The mandatory claim stamped on every ingested event. */
export const EXTERNAL_INGEST_MARKER = 'INGESTED'

/**
 * The metadata an adapter must not be allowed to forge: our own statement of
 * where the event came from and when *we* accepted it. This is derived
 * evidence, never a claim about the source's internal integrity.
 */
export interface ExternalProvenance {
  /** Always {@link EXTERNAL_INGEST_MARKER}; the event was ingested, not native. */
  readonly status: typeof EXTERNAL_INGEST_MARKER
  /** Always `false`: this gateway did not produce the underlying record. */
  readonly producedByThisGateway: false
  /** The id of the external system that supplied the record. */
  readonly sourceSystemId: string
  /** ISO-8601 instant at which we accepted the record (not the source's time). */
  readonly ingestedAt: string
}

/**
 * A normalized decision record from an external gateway.
 *
 * Kept deliberately small: the identity fields an audit event needs, the
 * model/route facts an adapter can supply, and an open `facts` bag for any
 * source-specific classification or control evidence. Everything present is
 * preserved verbatim in `event.metadata.external`; nothing is inferred about
 * the source we cannot substantiate.
 */
export interface ExternalAuditRecord {
  /** Id of the external source system, e.g. `higress`, `cmr`, `apig`. Required. */
  readonly sourceSystemId: string
  /** The external provider / chain identity, when the source has one. */
  readonly provider?: string
  /** The source's own chain or ledger id, when one exists. */
  readonly chainId?: string
  /** The request this decision served. Required. */
  readonly requestId: string
  /** When the external system says the event happened (ISO-8601). Required. */
  readonly at: string
  /** The actor/principal the external system reports. Required. */
  readonly actor: string
  /** The subject acted on; maps to the event `target`. */
  readonly subject?: string
  /** What the external system says happened. Required. */
  readonly action: string
  /** The model the caller requested. */
  readonly requestedModel?: string
  /** The model that actually served, per the external system. */
  readonly servedModel?: string
  /** Why the source routed as it did. */
  readonly routeReason?: string
  /** Outcome as reported by the source; normalized to `AuditOutcome` if known. */
  readonly outcome?: string
  /** Tenant/org identity as reported by the source. */
  readonly orgId?: string
  /** Source-supplied classification facts (data class, sensitivity, verdicts). */
  readonly classification?: Readonly<Record<string, unknown>>
  /** Source-supplied applied-control facts (guards, policies, approvers). */
  readonly controls?: Readonly<Record<string, unknown>>
  /** Any other source-specific facts worth preserving. */
  readonly facts?: Readonly<Record<string, unknown>>
}

/** Machine-readable reasons an external record can be refused. */
export type ExternalRecordRejection =
  | 'not-an-object'
  | 'missing-source-system-id'
  | 'missing-request-id'
  | 'missing-at'
  | 'invalid-at'
  | 'missing-actor'
  | 'missing-action'

/** Raised when an external record is malformed and cannot be ingested. */
export class ExternalRecordError extends Error {
  /** The machine-readable cause. */
  readonly reason: ExternalRecordRejection

  /**
   * @param reason - the machine-readable cause.
   * @param message - the human-readable explanation.
   */
  constructor(reason: ExternalRecordRejection, message: string) {
    super(message)
    this.name = 'ExternalRecordError'
    this.reason = reason
  }
}

/** Options shared by {@link mapExternalRecord} and {@link ingestExternalRecords}. */
export interface ExternalIngestOptions {
  /** Injectable ingest clock; defaults to `new Date()`. Test seam only. */
  readonly now?: () => Date
  /** Override the event type. Defaults to {@link EXTERNAL_INGEST_EVENT_TYPE}. */
  readonly type?: string
  /** Override the metadata namespace. Defaults to {@link EXTERNAL_METADATA_NAMESPACE}. */
  readonly namespace?: string
  /** Override the chain's logging mode for this batch's appends. */
  readonly mode?: AuditMode
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

/** Validate a record that crossed a runtime boundary (JS caller, parsed JSON). */
function validateRecord(record: unknown): ExternalAuditRecord {
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw new ExternalRecordError('not-an-object', 'external record must be a non-null object')
  }
  const r = record as Record<string, unknown>
  if (!nonEmptyString(r.sourceSystemId)) {
    throw new ExternalRecordError('missing-source-system-id', 'external record requires a sourceSystemId')
  }
  if (!nonEmptyString(r.requestId)) {
    throw new ExternalRecordError('missing-request-id', 'external record requires a requestId')
  }
  if (!nonEmptyString(r.at)) {
    throw new ExternalRecordError('missing-at', 'external record requires an at timestamp')
  }
  if (Number.isNaN(Date.parse(r.at))) {
    throw new ExternalRecordError('invalid-at', `external record has an invalid at timestamp: ${r.at}`)
  }
  if (!nonEmptyString(r.actor)) {
    throw new ExternalRecordError('missing-actor', 'external record requires an actor')
  }
  if (!nonEmptyString(r.action)) {
    throw new ExternalRecordError('missing-action', 'external record requires an action')
  }
  return record as ExternalAuditRecord
}

/** Normalize a source's outcome string; unknown values stay in metadata only. */
function outcomeOf(value: string | undefined): AuditOutcome | undefined {
  if (value === undefined) return undefined
  switch (value.trim().toLowerCase()) {
    case 'allow':
    case 'allowed':
    case 'permit':
    case 'permitted':
    case 'success':
    case 'ok':
      return 'allow'
    case 'deny':
    case 'denied':
    case 'block':
    case 'blocked':
    case 'reject':
    case 'rejected':
      return 'deny'
    case 'error':
    case 'fail':
    case 'failed':
    case 'failure':
      return 'error'
    default:
      return undefined
  }
}

/**
 * Map one external record to a native {@link AuditEvent}, stamping mandatory
 * ingest provenance. The raw record is preserved under the namespace; our
 * provenance object is written last so a source cannot forge the marker.
 *
 * @param record - the normalized external record.
 * @param options - type/namespace overrides and the ingest clock.
 * @returns an event that explicitly claims to be INGESTED, never native.
 * @throws {@link ExternalRecordError} when the record is malformed.
 */
export function mapExternalRecord(
  record: ExternalAuditRecord,
  options: ExternalIngestOptions = {},
): AuditEvent {
  const valid = validateRecord(record)
  const namespace = options.namespace ?? EXTERNAL_METADATA_NAMESPACE
  const type = options.type ?? EXTERNAL_INGEST_EVENT_TYPE
  const now = options.now ?? (() => new Date())

  const provenance: ExternalProvenance = {
    status: EXTERNAL_INGEST_MARKER,
    producedByThisGateway: false,
    sourceSystemId: valid.sourceSystemId,
    ingestedAt: now().toISOString(),
  }

  // Preserve every field the source supplied, then overwrite provenance with
  // ours so an adapter cannot smuggle in a competing claim.
  const external: Record<string, unknown> = {
    ...(valid as unknown as Readonly<Record<string, unknown>>),
    [EXTERNAL_PROVENANCE_KEY]: provenance,
  }

  const target = valid.subject ?? valid.servedModel ?? valid.requestedModel
  const outcome = outcomeOf(valid.outcome)

  return {
    type,
    actor: valid.actor,
    action: valid.action,
    ...(target === undefined ? {} : { target }),
    requestId: valid.requestId,
    ...(valid.orgId === undefined ? {} : { orgId: valid.orgId }),
    ...(outcome === undefined ? {} : { outcome }),
    metadata: { [namespace]: external },
  }
}

/**
 * Ingest a batch of external records into a chain.
 *
 * The whole batch is validated and mapped before any append, so a malformed
 * record fails closed leaving the chain untouched. On success the chain grows
 * by exactly the number of records accepted.
 *
 * @param chain - the append-only audit chain to write to.
 * @param records - the external records, in their source order.
 * @param options - forwarded to {@link mapExternalRecord}; `mode` overrides the
 *   chain's default logging mode for these appends.
 * @returns the number of records appended.
 * @throws {@link ExternalRecordError} (with a machine-readable `reason`) when
 *   any record is malformed; no records are appended in that case.
 */
export function ingestExternalRecords(
  chain: AuditChain,
  records: Iterable<ExternalAuditRecord>,
  options: ExternalIngestOptions = {},
): number {
  const batch = Array.from(records)
  const events: AuditEvent[] = []
  for (const [index, record] of batch.entries()) {
    try {
      events.push(mapExternalRecord(record, options))
    } catch (error) {
      if (error instanceof ExternalRecordError) {
        throw new ExternalRecordError(error.reason, `record ${index}: ${error.message}`)
      }
      throw error
    }
  }

  const mode = options.mode
  for (const event of events) {
    if (mode === undefined) chain.append(event)
    else chain.append(event, mode)
  }
  return events.length
}
