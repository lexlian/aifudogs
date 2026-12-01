// SPDX-License-Identifier: Apache-2.0
/**
 * Signed SIEM batches.
 *
 * A transport credential proves the sender could talk to the SIEM, not that
 * the batch is the one the gateway exported. These tests pin a verifiable
 * Ed25519 signature over a deterministic, vendor-independent payload, and
 * make sure the existing 2xx-with-error detections were not disturbed.
 */

import { describe, expect, it } from 'vitest'
import {
  ElasticBulkSink,
  KafkaSink,
  LokiSink,
  SIEM_KID_HEADER,
  SIEM_SIGNATURE_HEADER,
  SplunkHecSink,
  batchSignaturePayload,
  verifyBatchSignature,
} from '../src/siem.ts'
import type { KafkaMessage, SiemFetch, SiemResponse } from '../src/siem.ts'
import type { AuditRecord } from '../src/chain.ts'
import { AuditChain } from '../src/chain.ts'
import { Ed25519Signer, Ed25519Verifier, generateEd25519KeyPair } from '../src/signing.ts'
import { event, fixedClock } from './helpers.ts'

const keys = generateEd25519KeyPair()
const signer = new Ed25519Signer({ privateKey: keys.privateKeyPem, kid: 'audit-2026-11' })
const verifier = new Ed25519Verifier({ publicKey: keys.publicKeyPem, kid: signer.kid })

interface Captured {
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

/** A fetch double that captures the exact request the driver sent. */
function capture(target: Captured[], answer: { ok?: boolean; status?: number; body?: string } = {}): SiemFetch {
  return async (_url, init) => {
    target.push({ headers: { ...init.headers }, body: init.body })
    const response: SiemResponse = {
      ok: answer.ok ?? true,
      status: answer.status ?? 204,
      text: async () => answer.body ?? '',
    }
    return response
  }
}

function records(): readonly AuditRecord[] {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of ['one', 'two', 'three']) chain.append(event({ action }))
  return chain.records()
}

function expectValid(batch: readonly AuditRecord[], headers: Readonly<Record<string, string>>): void {
  const signature = headers[SIEM_SIGNATURE_HEADER]
  expect(signature, 'the signature header must be present').toBeDefined()
  expect(headers[SIEM_KID_HEADER]).toBe(signer.kid)
  expect(verifyBatchSignature(batch, signature!, verifier, signer.kid)).toBe(true)
}

describe('batch signature payload', () => {
  it('is a sorted set of hash lines, independent of batch order', () => {
    const batch = records()
    const expected = batch.map(r => r.hash).sort().map(h => `${h}\n`).join('')
    expect(batchSignaturePayload(batch)).toBe(expected)
    expect(batchSignaturePayload([...batch].reverse())).toBe(expected)
  })

  it('changes when one record in the batch changes', () => {
    const batch = records()
    const tampered = batch.map((r, i) => i === 0 ? { ...r, hash: 'f'.repeat(64) } : r)
    expect(batchSignaturePayload(tampered)).not.toBe(batchSignaturePayload(batch))
  })
})

describe('HTTP SIEM drivers sign their batches', () => {
  const cases: ReadonlyArray<{
    name: string
    build: (fetch: SiemFetch) => { write(rs: readonly AuditRecord[]): Promise<void> }
  }> = [
    { name: 'Splunk HEC', build: fetch => new SplunkHecSink({ url: 'http://splunk.test', token: 'hec-token', fetch, signature: { signer } }) },
    { name: 'Elasticsearch', build: fetch => new ElasticBulkSink({ url: 'http://elastic.test', index: 'audit', fetch, signature: { signer } }) },
    { name: 'Loki', build: fetch => new LokiSink({ url: 'http://loki.test', fetch, signature: { signer } }) },
  ]

  for (const driver of cases) {
    it(`${driver.name}: emits a verifiable signature and kid header`, async () => {
      const sent: Captured[] = []
      const batch = records()
      await driver.build(capture(sent)).write(batch)
      expectValid(batch, sent[0]!.headers)
    })

    it(`${driver.name}: a tampered batch fails verification`, async () => {
      const sent: Captured[] = []
      const batch = records()
      await driver.build(capture(sent)).write(batch)
      const tampered = batch.map((r, i) => i === 1 ? { ...r, hash: '0'.repeat(64) } : r)
      const signature = sent[0]!.headers[SIEM_SIGNATURE_HEADER]!
      expect(verifyBatchSignature(tampered, signature, verifier, signer.kid)).toBe(false)
    })
  }

  it('honours custom header names', async () => {
    const sent: Captured[] = []
    const sink = new LokiSink({
      url: 'http://loki.test',
      fetch: capture(sent),
      signature: { signer, signatureHeader: 'X-Sig', kidHeader: 'X-Kid' },
    })
    await sink.write(records())
    expect(sent[0]!.headers['X-Kid']).toBe(signer.kid)
    expect(verifyBatchSignature(records(), sent[0]!.headers['X-Sig']!, verifier, signer.kid)).toBe(true)
    expect(sent[0]!.headers[SIEM_SIGNATURE_HEADER]).toBeUndefined()
  })

  it('leaves unsigned batches without signature headers', async () => {
    const sent: Captured[] = []
    await new LokiSink({ url: 'http://loki.test', fetch: capture(sent) }).write(records())
    expect(sent[0]!.headers).not.toHaveProperty(SIEM_SIGNATURE_HEADER)
    expect(sent[0]!.headers).not.toHaveProperty(SIEM_KID_HEADER)
  })

  it('keeps 2xx-with-error detection intact for Splunk', async () => {
    const sent: Captured[] = []
    const sink = new SplunkHecSink({
      url: 'http://splunk.test',
      token: 'bad',
      fetch: capture(sent, { status: 200, body: '{"text":"Invalid token","code":4}' }),
      signature: { signer },
    })
    await expect(sink.write(records())).rejects.toMatchObject({ name: 'AuditExportError', status: 200 })
    expectValid(records(), sent[0]!.headers)
  })

  it('keeps 2xx-with-error detection intact for Elasticsearch', async () => {
    const sent: Captured[] = []
    const sink = new ElasticBulkSink({
      url: 'http://elastic.test',
      index: 'audit',
      fetch: capture(sent, {
        status: 200,
        body: JSON.stringify({ errors: true, items: [{ index: { error: { type: 'mapper_parsing_exception', reason: 'bad field' } } }] }),
      }),
      signature: { signer },
    })
    await expect(sink.write(records())).rejects.toThrow(/mapper_parsing_exception/)
    expectValid(records(), sent[0]!.headers)
  })
})

describe('the Kafka driver signs each message', () => {
  it('puts the batch signature and kid in every message header', async () => {
    const batch = records()
    const sent: KafkaMessage[][] = []
    const producer = {
      connect: async () => { /* no-op */ },
      send: async (b: { readonly messages: readonly KafkaMessage[] }) => { sent.push([...b.messages]) },
      disconnect: async () => { /* no-op */ },
    }
    const sink = new KafkaSink({ topic: 'audit', producer, signature: { signer } })
    await sink.write(batch)

    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveLength(batch.length)
    for (const message of sent[0]!) {
      expectValid(batch, message.headers ?? {})
    }
  })
})
