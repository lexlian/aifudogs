// SPDX-License-Identifier: Apache-2.0
/**
 * SIEM export drivers (D62).
 *
 * The seam is {@link AuditSink} from `export.ts`: a sink takes records in
 * ledger order and resolves when the destination accepted the batch. This
 * module supplies the four vendors an auditor actually asks for, and each one
 * speaks the vendor's **wire protocol over HTTP** rather than embedding a
 * vendor SDK:
 *
 * | Driver | Endpoint | Dependency |
 * |---|---|---|
 * | {@link SplunkHecSink} | `POST /services/collector/event` | none |
 * | {@link ElasticBulkSink} | `POST /_bulk` | none |
 * | {@link LokiSink} | `POST /loki/api/v1/push` | none |
 * | {@link KafkaSink} | the Kafka protocol | `kafkajs`, injected or lazily loaded |
 *
 * That is the licence and dependency decision (D62): three of the four
 * need no code from anyone else, and Kafka — whose protocol is not something to
 * hand-roll — takes an injected producer or a package the deployment installs
 * itself. Nothing here grows the audit package's dependency closure.
 *
 * **A 2xx is not acceptance.** Splunk answers `200` with a non-zero `code`, and
 * the Elasticsearch `_bulk` API answers `200` with `"errors": true` while
 * individual documents failed. Both sinks read the body and fail the batch, so
 * a partial export cannot be mistaken for a delivered one. The batch is
 * re-sendable: every record is canonical JSON, and the Elasticsearch document
 * id is the record's hash, so a retry updates rather than duplicates.
 *
 * A batch may carry an Ed25519 signature over a deterministic payload
 * (sorted `hash\n` lines of its records). The signature travels in the vendor's
 * header seam where one exists; Kafka has no batch header, so the same batch
 * signature and `kid` are repeated in each message's headers. The bytes the
 * verifier checks are independent of the vendor envelope, so any driver's
 * batch can be verified from the records the SIEM stored.
 */

import { AuditExportError, recordLine } from './export.ts'
import type { AuditSink } from './export.ts'
import type { AuditRecord } from './chain.ts'
import type { Ed25519Verifier } from './signing.ts'

/** The response shape a driver needs: whether it succeeded, and the body. */
export interface SiemResponse {
  /** True for a 2xx status. */
  readonly ok: boolean
  /** The HTTP status. */
  readonly status: number
  /** The response body, for the vendors that report failure inside a 2xx. */
  text(): Promise<string>
}

/** The `fetch` shape the drivers use; `globalThis.fetch` fits. */
export type SiemFetch = (
  input: string,
  init: {
    readonly method: string
    readonly headers: Readonly<Record<string, string>>
    readonly body: string
  },
) => Promise<SiemResponse>

/** The vendor endpoint, given a base URL that may or may not name it. */
function endpoint(base: string, path: string): string {
  const trimmed = base.replace(/\/+$/, '')
  return trimmed.endsWith(path) ? trimmed : `${trimmed}${path}`
}

/** The record's instant, in epoch milliseconds. */
function instantOf(record: AuditRecord): number {
  const millis = Date.parse(record.at)
  if (Number.isNaN(millis)) {
    throw new AuditExportError(`the audit record ${String(record.seq)} has no valid instant ("${record.at}")`)
  }
  return millis
}

/** One line of an error, for a failure message. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** POST a body and classify the failure, if there is one. */
async function post(
  fetchImpl: SiemFetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  body: string,
): Promise<SiemResponse> {
  const response = await fetchImpl(url, { method: 'POST', headers, body })
  if (!response.ok) {
    throw new AuditExportError(`the SIEM rejected the batch with HTTP ${response.status}`, response.status)
  }
  return response
}

/** Read a JSON body, or `undefined` when the destination did not send one. */
async function jsonBody(response: SiemResponse): Promise<unknown> {
  const text = await response.text()
  if (text.trim().length === 0) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The default header carrying the base64 Ed25519 batch signature. */
export const SIEM_SIGNATURE_HEADER = 'X-Aifudogs-Audit-Signature'
/** The default header carrying the signing key's identity. */
export const SIEM_KID_HEADER = 'X-Aifudogs-Audit-Kid'

/** An Ed25519 signer, reduced to the seam the sinks need. `Ed25519Signer` fits. */
export interface SiemBatchSigner {
  /** Sign the canonical batch payload; returns base64. */
  sign(canonical: string): string
  /** The key identity, sent beside the signature. */
  readonly kid: string
}

/** Optional batch signing, shared by every SIEM driver. */
export interface SiemBatchSignatureOptions {
  /** The signer. Omit the whole option to keep unsigned batches. */
  readonly signer: SiemBatchSigner
  /** Overrides {@link SIEM_SIGNATURE_HEADER}. */
  readonly signatureHeader?: string
  /** Overrides {@link SIEM_KID_HEADER}. */
  readonly kidHeader?: string
}

/**
 * The deterministic bytes a batch signature covers: one `hash\n` line per
 * record, sorted by hash. Because the payload is a sorted set of record hashes,
 * the signature is independent of ledger order and of the vendor wire format.
 * @param records - the batch.
 * @returns the payload to sign or verify.
 */
export function batchSignaturePayload(records: readonly AuditRecord[]): string {
  return records.map(record => record.hash).sort().map(hash => `${hash}\n`).join('')
}

/**
 * Verify a batch signature against its records.
 * @param records - the records the SIEM received.
 * @param signature - the base64 signature from the signature header.
 * @param verifier - an Ed25519 verifier (or a structurally compatible seam).
 * @param kid - the key identity from the kid header; a mismatch refuses.
 * @returns true only when the signature covers exactly these records.
 */
export function verifyBatchSignature(
  records: readonly AuditRecord[],
  signature: string,
  verifier: Pick<Ed25519Verifier, 'verify' | 'kid'>,
  kid?: string,
): boolean {
  return verifier.verify(batchSignaturePayload(records), signature, kid)
}

/** Build the signature headers for one batch, or none when not configured. */
function signatureHeaders(
  records: readonly AuditRecord[],
  options: SiemBatchSignatureOptions | undefined,
): Readonly<Record<string, string>> {
  if (options === undefined || records.length === 0) return {}
  const payload = batchSignaturePayload(records)
  return {
    [options.signatureHeader ?? SIEM_SIGNATURE_HEADER]: options.signer.sign(payload),
    [options.kidHeader ?? SIEM_KID_HEADER]: options.signer.kid,
  }
}

/** The options every HTTP driver shares. */
export interface HttpSiemOptions {
  /** The base URL, e.g. `https://splunk.example.com:8088`. */
  readonly url: string
  /** The fetch implementation; defaults to the global. */
  readonly fetch?: SiemFetch
  /** Optional Ed25519 batch signature, emitted as request headers. */
  readonly signature?: SiemBatchSignatureOptions
}

/** The Splunk HTTP Event Collector endpoint this sink appends. */
const SPLUNK_HEC_PATH = '/services/collector/event'

/** Options for {@link SplunkHecSink}. */
export interface SplunkHecSinkOptions extends HttpSiemOptions {
  /** The HEC token. It travels in an `Authorization: Splunk` header. */
  readonly token: string
  /** The index the events land in. */
  readonly index?: string
  /** The `source` field; defaults to `aifudogs`. */
  readonly source?: string
  /** The `sourcetype` field; defaults to `aifudogs:audit`. */
  readonly sourcetype?: string
  /** The `host` field; omitted when not set. */
  readonly host?: string
}

/**
 * Splunk HTTP Event Collector.
 *
 * Each record becomes one HEC event whose `event` is the canonical record, so
 * the SIEM sees the same fields the chain hashed. The batch is one request of
 * newline-separated JSON objects — HEC's documented multi-event form.
 */
export class SplunkHecSink implements AuditSink {
  private readonly url: string
  private readonly token: string
  private readonly index: string | undefined
  private readonly source: string
  private readonly sourcetype: string
  private readonly host: string | undefined
  private readonly fetchImpl: SiemFetch
  private readonly signature: SiemBatchSignatureOptions | undefined

  constructor(options: SplunkHecSinkOptions) {
    if (typeof options.url !== 'string' || options.url.trim().length === 0) throw new Error('a Splunk HEC sink needs a url')
    if (typeof options.token !== 'string' || options.token.trim().length === 0) throw new Error('a Splunk HEC sink needs a token')
    this.url = endpoint(options.url, SPLUNK_HEC_PATH)
    this.token = options.token
    this.index = options.index
    this.source = options.source ?? 'aifudogs'
    this.sourcetype = options.sourcetype ?? 'aifudogs:audit'
    this.host = options.host
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.signature = options.signature
  }

  /**
   * POST one batch to the collector.
   * @param records - the records, ascending `seq`.
   * @throws AuditExportError - on a non-2xx, or a 2xx carrying a non-zero HEC code.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const body = records.map((record) => {
      const event: Record<string, unknown> = {
        // The chain signed these exact bytes. Rebuild the embedded record from
        // its canonical line instead of JSON.stringify's insertion order, so
        // the bytes Splunk stores match the bytes every other sink emits.
        event: JSON.parse(recordLine(record)) as AuditRecord,
        source: this.source,
        sourcetype: this.sourcetype,
        time: instantOf(record) / 1_000,
      }
      if (this.index !== undefined) event.index = this.index
      if (this.host !== undefined) event.host = this.host
      return JSON.stringify(event)
    }).join('\n')
    const response = await post(
      this.fetchImpl,
      this.url,
      {
        'content-type': 'application/json',
        authorization: `Splunk ${this.token}`,
        ...signatureHeaders(records, this.signature),
      },
      body,
    )
    // HEC reports some rejections inside a 2xx body: {"text":"...","code":<n>}.
    const parsed = await jsonBody(response) as { code?: unknown; text?: unknown } | undefined
    if (parsed !== undefined && typeof parsed.code === 'number' && parsed.code !== 0) {
      throw new AuditExportError(
        `the Splunk collector refused the batch (code ${String(parsed.code)}: ${String(parsed.text ?? 'no detail')})`,
        response.status,
      )
    }
  }
}

/** The Elasticsearch bulk endpoint this sink appends. */
const ELASTIC_BULK_PATH = '/_bulk'

/** Options for {@link ElasticBulkSink}. */
export interface ElasticBulkSinkOptions extends HttpSiemOptions {
  /** The index the records land in. */
  readonly index: string
  /** An API key, sent as `Authorization: ApiKey …`. */
  readonly apiKey?: string
  /** A basic-auth user, when an API key is not used. */
  readonly username?: string
  /** The basic-auth password. */
  readonly password?: string
}

/**
 * Elasticsearch / OpenSearch `_bulk`.
 *
 * One `index` action per record, with `_id` set to the record's hash: a retry
 * after a timeout rewrites the same document instead of appending a copy. A
 * `200` response with `"errors": true` is a failed batch, not an accepted one.
 */
export class ElasticBulkSink implements AuditSink {
  private readonly url: string
  private readonly index: string
  private readonly headers: Readonly<Record<string, string>>
  private readonly fetchImpl: SiemFetch
  private readonly signature: SiemBatchSignatureOptions | undefined

  constructor(options: ElasticBulkSinkOptions) {
    if (typeof options.url !== 'string' || options.url.trim().length === 0) throw new Error('an Elasticsearch sink needs a url')
    if (typeof options.index !== 'string' || options.index.trim().length === 0) throw new Error('an Elasticsearch sink needs an index')
    this.url = endpoint(options.url, ELASTIC_BULK_PATH)
    this.index = options.index
    const headers: Record<string, string> = { 'content-type': 'application/x-ndjson' }
    if (options.apiKey !== undefined) {
      headers.authorization = `ApiKey ${options.apiKey}`
    } else if (options.username !== undefined) {
      const encoded = Buffer.from(`${options.username}:${options.password ?? ''}`).toString('base64')
      headers.authorization = `Basic ${encoded}`
    }
    this.headers = headers
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.signature = options.signature
  }

  /**
   * POST one bulk request.
   * @param records - the records, ascending `seq`.
   * @throws AuditExportError - on a non-2xx, or a 2xx that reports item errors.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const body = records.map(record =>
      `${JSON.stringify({ index: { _index: this.index, _id: record.hash } })}\n${recordLine(record)}`,
    ).join('\n')
    const response = await post(this.fetchImpl, this.url, {
      ...this.headers,
      ...signatureHeaders(records, this.signature),
    }, `${body}\n`)

    const parsed = await jsonBody(response) as {
      errors?: unknown
      items?: ReadonlyArray<Record<string, { error?: { type?: unknown; reason?: unknown } }>>
    } | undefined
    if (parsed?.errors !== true) return
    const failure = (parsed.items ?? [])
      .map(item => Object.values(item)[0]?.error)
      .find(error => error !== undefined)
    const detail = failure === undefined
      ? 'no item detail'
      : `${String(failure.type ?? 'error')}: ${String(failure.reason ?? 'no reason')}`
    throw new AuditExportError(`the Elasticsearch bulk request indexed some documents with an error (${detail})`, response.status)
  }
}

/** The Loki push endpoint this sink appends. */
const LOKI_PUSH_PATH = '/loki/api/v1/push'

/** Options for {@link LokiSink}. */
export interface LokiSinkOptions extends HttpSiemOptions {
  /** The stream labels; defaults to `{ job: 'aifudogs', source: 'audit' }`. */
  readonly labels?: Readonly<Record<string, string>>
  /** The tenant, sent as `X-Scope-OrgID` when set. */
  readonly tenant?: string
}

/**
 * Grafana Loki push.
 *
 * Every record in a batch shares one label set, so the batch is one stream
 * whose values are `[nanoseconds, canonical record]` pairs — Loki's timestamp
 * is a string of nanoseconds, not milliseconds.
 */
export class LokiSink implements AuditSink {
  private readonly url: string
  private readonly labels: Readonly<Record<string, string>>
  private readonly tenant: string | undefined
  private readonly fetchImpl: SiemFetch
  private readonly signature: SiemBatchSignatureOptions | undefined

  constructor(options: LokiSinkOptions) {
    if (typeof options.url !== 'string' || options.url.trim().length === 0) throw new Error('a Loki sink needs a url')
    this.url = endpoint(options.url, LOKI_PUSH_PATH)
    this.labels = options.labels ?? { job: 'aifudogs', source: 'audit' }
    this.tenant = options.tenant
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.signature = options.signature
  }

  /**
   * POST one push request.
   * @param records - the records, ascending `seq`.
   * @throws AuditExportError - on a non-2xx.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    const values = records.map(record => [String(instantOf(record) * 1_000_000), recordLine(record)] as const)
    const body = JSON.stringify({ streams: [{ stream: this.labels, values }] })
    await post(this.fetchImpl, this.url, {
      'content-type': 'application/json',
      ...(this.tenant === undefined ? {} : { 'x-scope-orgid': this.tenant }),
      ...signatureHeaders(records, this.signature),
    }, body)
  }
}

/** One Kafka message, in the shape the producer seam accepts. */
export interface KafkaMessage {
  /** The partition key. */
  readonly key?: string
  /** The message body: the canonical record. */
  readonly value: string
  /**
   * Vendor message headers. `kafkajs` accepts string values here. When batch
   * signing is configured, the batch signature and `kid` are repeated in every
   * message, because Kafka has no batch-level header seam.
   */
  readonly headers?: Readonly<Record<string, string>>
}

/** The producer a Kafka sink drives. `kafkajs`'s producer satisfies it. */
export interface KafkaProducerLike {
  /** Open the connections. */
  connect(): Promise<void>
  /** Send one batch to one topic. */
  send(batch: { readonly topic: string; readonly messages: readonly KafkaMessage[] }): Promise<unknown>
  /** Close the connections. */
  disconnect(): Promise<void>
}

/** Options for {@link KafkaSink}. */
export interface KafkaSinkOptions {
  /** The topic the records land in. */
  readonly topic: string
  /** The brokers; unused when a producer is injected. */
  readonly brokers?: readonly string[]
  /** The client id; defaults to `aifudogs`. */
  readonly clientId?: string
  /**
   * The partition key every record of one chain shares. A constant key keeps
   * one chain on one partition, which is what preserves `seq` order for a
   * consumer; defaults to `aifudogs-audit`.
   */
  readonly key?: string
  /**
   * The producer. Inject one to use any client, or to test without a broker;
   * when omitted, the sink lazily imports `kafkajs`.
   */
  readonly producer?: KafkaProducerLike
  /**
   * Optional Ed25519 batch signature. Kafka has no batch header, so the same
   * signature and `kid` are attached to each message's `headers` field.
   */
  readonly signature?: SiemBatchSignatureOptions
}

/** The "install the client yourself" message, in one place. */
const KAFKA_MISSING = 'the kafkajs package is not installed; install it, or pass a producer to KafkaSink'

/**
 * Kafka, through an injected producer or a lazily loaded `kafkajs`.
 *
 * The audit package does not depend on a Kafka client: the protocol is not
 * something to hand-roll, and a driver that is always installed is not
 * optional (D62). A deployment either passes its own producer or installs
 * `kafkajs`, which the sink loads on first write.
 */
export class KafkaSink implements AuditSink {
  private readonly topic: string
  private readonly brokers: readonly string[]
  private readonly clientId: string
  private readonly key: string
  private producer: KafkaProducerLike | undefined
  private readonly ownsProducer: boolean
  private connected: Promise<void> | undefined
  private readonly signature: SiemBatchSignatureOptions | undefined

  constructor(options: KafkaSinkOptions) {
    if (typeof options.topic !== 'string' || options.topic.trim().length === 0) throw new Error('a Kafka sink needs a topic')
    this.topic = options.topic
    this.brokers = options.brokers ?? []
    this.clientId = options.clientId ?? 'aifudogs'
    this.key = options.key ?? 'aifudogs-audit'
    this.producer = options.producer
    this.ownsProducer = options.producer === undefined
    this.signature = options.signature
  }

  /** Load `kafkajs` and build a producer, once. */
  private async createProducer(): Promise<KafkaProducerLike> {
    if (this.brokers.length === 0) throw new Error('a Kafka sink needs brokers when no producer is injected')
    // A non-literal specifier keeps `kafkajs` out of the type-checked and
    // installed closure: the module is resolved at run time, if it is there.
    const specifier = 'kafkajs'
    let module: { Kafka?: new (config: { brokers: readonly string[]; clientId?: string }) => { producer(): KafkaProducerLike } }
    try {
      module = await import(specifier) as typeof module
    } catch {
      throw new AuditExportError(KAFKA_MISSING)
    }
    if (module.Kafka === undefined) throw new AuditExportError(KAFKA_MISSING)
    return new module.Kafka({ brokers: this.brokers, clientId: this.clientId }).producer()
  }

  /** Connect on the first write, and only once. */
  private async ensureConnected(): Promise<KafkaProducerLike> {
    if (this.producer === undefined) this.producer = await this.createProducer()
    this.connected ??= this.producer.connect()
    await this.connected
    return this.producer
  }

  /**
   * Send one batch.
   * @param records - the records, ascending `seq`.
   * @throws AuditExportError - when the producer cannot be loaded or send fails.
   */
  async write(records: readonly AuditRecord[]): Promise<void> {
    if (records.length === 0) return
    let producer: KafkaProducerLike
    try {
      producer = await this.ensureConnected()
    } catch (error) {
      if (error instanceof AuditExportError) throw error
      throw new AuditExportError(`the Kafka producer could not connect: ${describe(error)}`)
    }
    const headers = signatureHeaders(records, this.signature)
    const hasHeaders = Object.keys(headers).length > 0
    try {
      await producer.send({
        topic: this.topic,
        messages: records.map(record => ({
          key: this.key,
          value: recordLine(record),
          ...(hasHeaders ? { headers } : {}),
        })),
      })
    } catch (error) {
      throw new AuditExportError(`the Kafka producer rejected the batch: ${describe(error)}`)
    }
  }

  /**
   * Disconnect the producer this sink created.
   *
   * An injected producer belongs to the caller, so it is left connected.
   */
  async close(): Promise<void> {
    if (!this.ownsProducer) return
    if (this.producer !== undefined) await this.producer.disconnect()
    this.producer = undefined
    this.connected = undefined
  }
}
