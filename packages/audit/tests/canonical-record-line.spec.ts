// SPDX-License-Identifier: Apache-2.0
/**
 * One canonical audit-record line, on every wire.
 *
 * The chain hashes `canonicalJson(record)`, so that is the only byte string a
 * retry or a cross-sink comparison can compare against. The fixture below has
 * its keys inserted deliberately OUT of canonical order: `JSON.stringify` of
 * it differs from its canonical form, so a sink that embeds the record object
 * the naive way fails these assertions while one that embeds its canonical
 * line passes. Every sink's wire envelope is otherwise asserted unchanged.
 */

import { describe, expect, it } from 'vitest'
import {
  canonicalJson,
  ElasticBulkSink,
  KafkaSink,
  LokiSink,
  NdjsonHttpSink,
  SplunkHecSink,
  toNdjson,
} from '@aifudogs/gateway-audit'
import type {
  AuditRecord,
  FetchLike,
  KafkaMessage,
  KafkaProducerLike,
  SiemFetch,
} from '@aifudogs/gateway-audit'

/**
 * One record with reverse-inserted keys at every object level. Canonical JSON
 * sorts keys ascending, so `JSON.stringify` of this object is NOT canonical.
 * @returns the record.
 */
function outOfOrderRecord(): AuditRecord {
  return {
    seq: 7,
    hash: 'a'.repeat(64),
    prevHash: 'b'.repeat(64),
    mode: 'metadata_only',
    at: '2026-11-11T00:00:00.000Z',
    event: {
      outputHash: 'f'.repeat(64),
      inputHash: 'e'.repeat(64),
      outcome: 'allow',
      target: 'acme/eng',
      action: 'delegation.create',
      actor: 'admin:alice',
      type: 'administration.action',
      metadata: { zeta: 1, alpha: 2 },
    },
  }
}

/** An HTTP fetch that captures request bodies and answers success. */
function captureHttp(): { fetch: SiemFetch & FetchLike; bodies: string[] } {
  const bodies: string[] = []
  const fetch = async (_input: string, init: { readonly body: string }) => {
    bodies.push(init.body)
    return { ok: true, status: 200, text: async () => '{"text":"Success","code":0,"errors":false}' }
  }
  return { fetch, bodies }
}

/** A Kafka producer that captures sent messages. */
function captureKafka(): { producer: KafkaProducerLike; messages: KafkaMessage[] } {
  const messages: KafkaMessage[] = []
  const producer: KafkaProducerLike = {
    connect: async () => {
      /* nothing to connect */
    },
    send: async (batch) => {
      messages.push(...batch.messages)
    },
    disconnect: async () => {
      /* nothing to close */
    },
  }
  return { producer, messages }
}

describe('one canonical audit-record line across all sinks', () => {
  it('uses a fixture whose insertion order really is non-canonical', () => {
    const record = outOfOrderRecord()
    expect(JSON.stringify(record)).not.toBe(canonicalJson(record))
  })

  it('Splunk HEC: the embedded event serializes to the canonical bytes', async () => {
    const record = outOfOrderRecord()
    const capture = captureHttp()
    await new SplunkHecSink({ url: 'http://splunk.invalid', token: 't', fetch: capture.fetch }).write([record])

    expect(capture.bodies).toHaveLength(1)
    const envelope = JSON.parse(capture.bodies[0]!) as Record<string, unknown>
    // The wire envelope is unchanged: only the embedded record is canonical.
    expect(Object.keys(envelope).sort()).toEqual(['event', 'source', 'sourcetype', 'time'])
    expect(envelope.source).toBe('aifudogs')
    expect(envelope.sourcetype).toBe('aifudogs:audit')
    expect(envelope.time).toBe(Date.parse(record.at) / 1_000)
    expect(JSON.stringify(envelope.event)).toBe(canonicalJson(record))
  })

  it('Elasticsearch: the document line is the canonical bytes', async () => {
    const record = outOfOrderRecord()
    const capture = captureHttp()
    await new ElasticBulkSink({ url: 'http://elastic.invalid', index: 'audit', fetch: capture.fetch }).write([record])

    expect(capture.bodies).toHaveLength(1)
    const lines = capture.bodies[0]!.trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toEqual({ index: { _index: 'audit', _id: record.hash } })
    expect(lines[1]).toBe(canonicalJson(record))
  })

  it('Loki: the stream value is the canonical bytes', async () => {
    const record = outOfOrderRecord()
    const capture = captureHttp()
    await new LokiSink({ url: 'http://loki.invalid', fetch: capture.fetch }).write([record])

    expect(capture.bodies).toHaveLength(1)
    const body = JSON.parse(capture.bodies[0]!) as { streams: Array<{ values: Array<[string, string]> }> }
    const value = body.streams[0]!.values[0]!
    expect(value[0]).toBe(String(Date.parse(record.at) * 1_000_000))
    expect(value[1]).toBe(canonicalJson(record))
  })

  it('Kafka: the message value is the canonical bytes', async () => {
    const record = outOfOrderRecord()
    const capture = captureKafka()
    await new KafkaSink({ topic: 'audit', producer: capture.producer }).write([record])

    expect(capture.messages).toHaveLength(1)
    expect(capture.messages[0]!.key).toBe('aifudogs-audit')
    expect(capture.messages[0]!.value).toBe(canonicalJson(record))
  })

  it('NDJSON envelope: the body line is the canonical bytes', async () => {
    const record = outOfOrderRecord()
    const capture = captureHttp()
    await new NdjsonHttpSink({ url: 'http://siem.invalid', fetch: capture.fetch }).write([record])

    expect(capture.bodies).toHaveLength(1)
    expect(capture.bodies[0]).toBe(`${canonicalJson(record)}\n`)
    expect(toNdjson([record])).toBe(`${canonicalJson(record)}\n`)
  })

  it('changes nothing for a record whose keys are already canonical', async () => {
    // Parsing a canonical line yields an object whose insertion order is
    // already canonical, so the old JSON.stringify bytes were correct here.
    const record = JSON.parse(canonicalJson(outOfOrderRecord())) as AuditRecord
    expect(JSON.stringify(record)).toBe(canonicalJson(record))

    const capture = captureHttp()
    await new SplunkHecSink({ url: 'http://splunk.invalid', token: 't', fetch: capture.fetch }).write([record])
    const envelope = JSON.parse(capture.bodies[0]!) as Record<string, unknown>
    expect(JSON.stringify(envelope.event)).toBe(JSON.stringify(record))
  })
})
