// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  EXTERNAL_INGEST_EVENT_TYPE,
  EXTERNAL_INGEST_MARKER,
  EXTERNAL_METADATA_NAMESPACE,
  EXTERNAL_PROVENANCE_KEY,
  ExternalRecordError,
  ingestExternalRecords,
  mapExternalRecord,
} from '@aifudogs/gateway-audit'
import type {
  AuditEvent,
  ExternalAuditRecord,
  ExternalProvenance,
  ExternalRecordRejection,
} from '@aifudogs/gateway-audit'
import { fixedClock } from './helpers.ts'

/** The external-record ingest seam. No adapter ships with the port. */

const INGEST_AT = new Date('2026-11-19T12:34:56.000Z')

function makeRecord(overrides: Partial<ExternalAuditRecord> = {}): ExternalAuditRecord {
  return {
    sourceSystemId: 'higress-prod',
    provider: 'openai',
    chainId: 'external-chain-1',
    requestId: 'req-123',
    at: '2026-11-19T09:00:00.000Z',
    actor: 'principal:alice',
    subject: 'gpt-4o',
    action: 'chat:complete',
    requestedModel: 'gpt-4o',
    servedModel: 'gpt-4o-2024-08-06',
    routeReason: 'tier:premium',
    outcome: 'allowed',
    orgId: 'acme',
    classification: { dataClass: 'confidential' },
    controls: { guardrail: 'pii-filter' },
    facts: { region: 'us-east' },
    ...overrides,
  }
}

function externalOf(event: AuditEvent): Record<string, unknown> {
  return event.metadata?.[EXTERNAL_METADATA_NAMESPACE] as Record<string, unknown>
}

function provenanceOf(event: AuditEvent): ExternalProvenance {
  return externalOf(event)[EXTERNAL_PROVENANCE_KEY] as ExternalProvenance
}

function rejectionOf(fn: () => unknown): ExternalRecordRejection | undefined {
  try {
    fn()
  } catch (error) {
    if (error instanceof ExternalRecordError) return error.reason
    throw error
  }
  return undefined
}

describe('external record ingest port', () => {
  describe('mapExternalRecord — mapping fidelity', () => {
    it('maps identity fields and preserves every source fact under the namespace', () => {
      const event = mapExternalRecord(makeRecord(), { now: () => INGEST_AT })

      expect(event.type).toBe(EXTERNAL_INGEST_EVENT_TYPE)
      expect(event.actor).toBe('principal:alice')
      expect(event.action).toBe('chat:complete')
      expect(event.target).toBe('gpt-4o') // `subject` wins over the served model
      expect(event.requestId).toBe('req-123')
      expect(event.orgId).toBe('acme')
      expect(event.outcome).toBe('allow') // 'allowed' normalized to the native union
      expect(event.traceId).toBeUndefined() // no false cross-link claim

      const external = externalOf(event)
      expect(external.sourceSystemId).toBe('higress-prod')
      expect(external.provider).toBe('openai')
      expect(external.chainId).toBe('external-chain-1')
      expect(external.at).toBe('2026-11-19T09:00:00.000Z')
      expect(external.requestedModel).toBe('gpt-4o')
      expect(external.servedModel).toBe('gpt-4o-2024-08-06')
      expect(external.routeReason).toBe('tier:premium')
      expect(external.outcome).toBe('allowed') // raw value preserved verbatim
      expect(external.classification).toEqual({ dataClass: 'confidential' })
      expect(external.controls).toEqual({ guardrail: 'pii-filter' })
      expect(external.facts).toEqual({ region: 'us-east' })
    })

    it('falls back to the served/requested model for target when no subject exists', () => {
      const served = mapExternalRecord(makeRecord({ subject: undefined, servedModel: 'served-1' }))
      expect(served.target).toBe('served-1')
      const requested = mapExternalRecord(
        makeRecord({ subject: undefined, servedModel: undefined, requestedModel: 'asked-1' }),
      )
      expect(requested.target).toBe('asked-1')
    })

    it('normalizes known outcomes but keeps unrecognized ones in metadata only', () => {
      expect(mapExternalRecord(makeRecord({ outcome: 'denied' })).outcome).toBe('deny')
      expect(mapExternalRecord(makeRecord({ outcome: 'FAILURE' })).outcome).toBe('error')
      const unknown = mapExternalRecord(makeRecord({ outcome: 'quarantined' }))
      expect(unknown.outcome).toBeUndefined()
      expect(externalOf(unknown).outcome).toBe('quarantined')
    })

    it('honors type and namespace overrides', () => {
      const event = mapExternalRecord(makeRecord(), { type: 'custom.ingest', namespace: 'vendor' })
      expect(event.type).toBe('custom.ingest')
      expect(event.metadata?.vendor).toBeDefined()
      expect(event.metadata?.[EXTERNAL_METADATA_NAMESPACE]).toBeUndefined()
      expect((event.metadata?.vendor as Record<string, unknown>)[EXTERNAL_PROVENANCE_KEY]).toBeDefined()
    })
  })

  describe('provenance is mandatory', () => {
    it('stamps the ingest marker with an injected clock', () => {
      const event = mapExternalRecord(makeRecord(), { now: () => INGEST_AT })
      const provenance = provenanceOf(event)

      expect(provenance.status).toBe(EXTERNAL_INGEST_MARKER)
      expect(provenance.status).toBe('INGESTED')
      expect(provenance.producedByThisGateway).toBe(false)
      expect(provenance.sourceSystemId).toBe('higress-prod')
      expect(provenance.ingestedAt).toBe('2026-11-19T12:34:56.000Z')
    })

    it('uses a parseable ingest timestamp by default', () => {
      const provenance = provenanceOf(mapExternalRecord(makeRecord()))
      expect(Number.isNaN(Date.parse(provenance.ingestedAt))).toBe(false)
    })

    it('does not let a source forge the provenance marker', () => {
      const forged = mapExternalRecord({
        ...makeRecord(),
        provenance: { status: 'native', producedByThisGateway: true },
      } as ExternalAuditRecord)
      expect(provenanceOf(forged).status).toBe(EXTERNAL_INGEST_MARKER)
      expect(provenanceOf(forged).producedByThisGateway).toBe(false)
    })

    it('never claims native production', () => {
      const event = mapExternalRecord(makeRecord())
      expect(event.type).not.toBe('inference.request')
      expect(event.traceId).toBeUndefined()
      expect(provenanceOf(event).status).toBe('INGESTED')
      expect(provenanceOf(event).producedByThisGateway).toBe(false)
    })
  })

  describe('malformed records fail closed', () => {
    const cases: ReadonlyArray<{ name: string; record: unknown; reason: ExternalRecordRejection }> = [
      { name: 'null', record: null, reason: 'not-an-object' },
      { name: 'a primitive', record: 'record', reason: 'not-an-object' },
      { name: 'an array', record: [], reason: 'not-an-object' },
      { name: 'a blank sourceSystemId', record: makeRecord({ sourceSystemId: '' }), reason: 'missing-source-system-id' },
      { name: 'a blank requestId', record: makeRecord({ requestId: '' }), reason: 'missing-request-id' },
      { name: 'a blank at', record: makeRecord({ at: '' }), reason: 'missing-at' },
      { name: 'an invalid at', record: makeRecord({ at: 'not-a-date' }), reason: 'invalid-at' },
      { name: 'a blank actor', record: makeRecord({ actor: '' }), reason: 'missing-actor' },
      { name: 'a blank action', record: makeRecord({ action: '' }), reason: 'missing-action' },
    ]

    for (const { name, record, reason } of cases) {
      it(`refuses ${name} with a machine-readable reason`, () => {
        const fn = () => mapExternalRecord(record as ExternalAuditRecord)
        expect(() => fn()).toThrowError(ExternalRecordError)
        expect(rejectionOf(fn)).toBe(reason)
      })
    }

    it('reports the offending index in the error message', () => {
      const chain = new AuditChain({ clock: fixedClock() })
      expect(() =>
        ingestExternalRecords(chain, [makeRecord({ requestId: 'ok' }), makeRecord({ actor: '' })]),
      ).toThrowError(/record 1/)
    })
  })

  describe('ingestExternalRecords', () => {
    it('grows the chain by exactly the accepted count and stays verifiable', () => {
      const chain = new AuditChain({ clock: fixedClock() })
      const before = chain.records().length
      const count = ingestExternalRecords(
        chain,
        [
          makeRecord({ requestId: 'a' }),
          makeRecord({ requestId: 'b' }),
          makeRecord({ requestId: 'c' }),
        ],
        { now: () => INGEST_AT },
      )

      expect(count).toBe(3)
      expect(chain.records().length).toBe(before + 3)
      expect(chain.verify().valid).toBe(true)
      for (const record of chain.records().slice(before)) {
        expect(provenanceOf(record.event).status).toBe(EXTERNAL_INGEST_MARKER)
      }
    })

    it('accepts a lazy iterable', () => {
      function* records(): Iterable<ExternalAuditRecord> {
        yield makeRecord({ requestId: 'g1' })
        yield makeRecord({ requestId: 'g2' })
      }
      const chain = new AuditChain({ clock: fixedClock() })
      expect(ingestExternalRecords(chain, records())).toBe(2)
      expect(chain.records().length).toBe(2)
    })

    it('appends nothing when any record in the batch is malformed', () => {
      const chain = new AuditChain({ clock: fixedClock() })
      const before = chain.records().length
      expect(() =>
        ingestExternalRecords(chain, [makeRecord({ requestId: 'ok' }), makeRecord({ at: 'bad' })]),
      ).toThrowError(ExternalRecordError)
      expect(chain.records().length).toBe(before)
      expect(chain.verify().valid).toBe(true)
    })

    it('forwards a mode override to the chain', () => {
      const chain = new AuditChain({ clock: fixedClock() })
      expect(ingestExternalRecords(chain, [makeRecord()], { mode: 'full_payload' })).toBe(1)
      expect(chain.records()[0]?.mode).toBe('full_payload')
    })
  })
})
