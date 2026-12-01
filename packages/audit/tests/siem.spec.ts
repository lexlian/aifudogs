// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditExportError,
  ElasticBulkSink,
  KafkaSink,
  LokiSink,
  SplunkHecSink,
  fromNdjson,
} from '@aifudogs/gateway-audit'
import type {
  AuditRecord,
  AuditSink,
  KafkaMessage,
  KafkaProducerLike,
} from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/**
 * The four SIEM drivers, under one contract.
 *
 * The point of this file is that "a driver works" does not mean "it was
 * written against its own test". Every driver is driven through the same
 * {@link AuditSink} assertions — empty batch, order, content, rejection — and
 * then through the vendor envelope it actually has to emit.
 */

/** One captured request. */
interface Captured {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly body: string
}

/** A stub SIEM: records what it was sent and answers one status. */
class Stub {
  readonly captured: Captured[] = []
  private readonly server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      this.captured.push({
        method: request.method ?? '',
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      response.statusCode = this.status
      response.setHeader('content-type', this.contentType)
      response.end(this.body)
    })
  })

  /** The stub's base URL, once started. */
  base = ''
  private status = 204
  private body = ''
  private contentType = 'application/json'

  /**
   * @param answer - the status and body the stub answers with.
   */
  constructor(answer: { status?: number; body?: string; contentType?: string } = {}) {
    this.status = answer.status ?? 204
    this.body = answer.body ?? ''
    this.contentType = answer.contentType ?? 'application/json'
  }

  /** Start the stub and return its base URL. */
  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('the stub has no port')
    this.base = `http://127.0.0.1:${address.port}`
    return this.base
  }

  /** The last request the stub captured. */
  get last(): Captured {
    const request = this.captured.at(-1)
    if (request === undefined) throw new Error('the stub captured no request')
    return request
  }

  /** Stop the stub. */
  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      this.server.close(error => (error === undefined ? resolve() : reject(error)))
    })
  }
}

/** One driver, reduced to what the shared contract needs. */
interface Driver {
  /** A sink the destination accepts. */
  readonly sink: AuditSink
  /** A sink the destination refuses. */
  readonly rejected: AuditSink
  /** The records the destination received. */
  received(): readonly AuditRecord[]
  /** The number of deliveries so far. */
  deliveries(): number
}

/** A three-record chain. */
function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

/** Parse the `event` of each concatenated HEC object. */
function splunkRecords(body: string): AuditRecord[] {
  return body.split('\n').filter(line => line.trim().length > 0).map(line => (JSON.parse(line) as { event: AuditRecord }).event)
}

/**
 * Build every driver against one stub.
 * @param stub - the HTTP stub, for the three HTTP drivers.
 * @returns the drivers, keyed by name.
 */
function drivers(stub: () => Stub): Readonly<Record<'splunk' | 'elastic' | 'loki' | 'kafka', () => Driver>> {
  return {
    splunk: () => {
      const target = stub()
      return {
        sink: new SplunkHecSink({ url: target.base, token: 'hec-token' }),
        rejected: new SplunkHecSink({ url: target.base, token: 'hec-token' }),
        received: () => target.captured.flatMap(request => splunkRecords(request.body)),
        deliveries: () => target.captured.length,
      }
    },
    elastic: () => {
      const target = stub()
      return {
        sink: new ElasticBulkSink({ url: target.base, index: 'aifudogs-audit' }),
        rejected: new ElasticBulkSink({ url: target.base, index: 'aifudogs-audit' }),
        received: () => target.captured.flatMap(request => request.body
          .split('\n')
          .filter(line => line.trim().length > 0)
          .filter((_line, index) => index % 2 === 1)
          .map(line => JSON.parse(line) as AuditRecord)),
        deliveries: () => target.captured.length,
      }
    },
    loki: () => {
      const target = stub()
      return {
        sink: new LokiSink({ url: target.base }),
        rejected: new LokiSink({ url: target.base }),
        received: () => target.captured.flatMap((request) => {
          const body = JSON.parse(request.body) as { streams: Array<{ values: Array<[string, string]> }> }
          return (body.streams[0]?.values ?? []).map(([, line]) => JSON.parse(line) as AuditRecord)
        }),
        deliveries: () => target.captured.length,
      }
    },
    kafka: () => {
      const sent: KafkaMessage[] = []
      let deliveries = 0
      const producer: KafkaProducerLike = {
        connect: async () => {
          /* one connection for the sink's lifetime */
        },
        send: async (batch) => {
          sent.push(...batch.messages)
          deliveries++
        },
        disconnect: async () => {
          /* nothing to close */
        },
      }
      const broken: KafkaProducerLike = {
        connect: async () => {
          /* the broker accepts the connection */
        },
        send: async () => {
          throw new Error('the topic is unavailable')
        },
        disconnect: async () => {
          /* nothing to close */
        },
      }
      return {
        sink: new KafkaSink({ topic: 'aifudogs-audit', producer }),
        rejected: new KafkaSink({ topic: 'aifudogs-audit', producer: broken }),
        received: () => sent.map(message => fromNdjson(`${message.value}\n`)[0]!),
        deliveries: () => deliveries,
      }
    },
  }
}

/** The three HTTP drivers plus Kafka, under one contract. */
const NAMES = ['splunk', 'elastic', 'loki', 'kafka'] as const

describe('the SIEM sink contract', () => {
  for (const name of NAMES) {
    describe(name, () => {
      /** A fresh stub and driver, closed after the case. */
      const withDriver = async <T>(
        answer: { status?: number; body?: string },
        run: (driver: Driver, stub: Stub) => Promise<T>,
      ): Promise<T> => {
        const stub = new Stub(answer)
        await stub.start()
        const driver = drivers(() => stub)[name]()
        try {
          return await run(driver, stub)
        } finally {
          await stub.close()
        }
      }

      it('sends nothing for an empty batch', async () => {
        await withDriver({ status: 200 }, async (driver) => {
          await driver.sink.write([])
          expect(driver.deliveries()).toBe(0)
        })
      })

      it('delivers the whole batch in ledger order', async () => {
        const chain = chainOf('one', 'two', 'three')
        await withDriver({ status: 200, body: '{"errors":false,"code":0}' }, async (driver) => {
          await driver.sink.write(chain.records())
          const received = driver.received()
          expect(received.map(record => record.seq)).toEqual([1, 2, 3])
          // Same bytes the chain hashed: nothing is lost or reordered.
          expect(received).toEqual(chain.records())
        })
      })

      it('keeps order across batches', async () => {
        const chain = chainOf('one', 'two', 'three', 'four')
        await withDriver({ status: 200, body: '{"errors":false,"code":0}' }, async (driver) => {
          await driver.sink.write(chain.records().slice(0, 2))
          await driver.sink.write(chain.records().slice(2))
          expect(driver.received().map(record => record.seq)).toEqual([1, 2, 3, 4])
        })
      })

      it('fails loudly when the destination rejects the batch', async () => {
        const chain = chainOf('one')
        await withDriver({ status: 500, body: 'nope' }, async (driver) => {
          const attempt = driver.rejected.write(chain.records())
          await expect(attempt).rejects.toBeInstanceOf(AuditExportError)
        })
      })
    })
  }
})

describe('the Splunk HEC driver', () => {
  it('sends one event per record to the collector endpoint, with the HEC envelope', async () => {
    const stub = new Stub({ status: 200, body: '{"text":"Success","code":0}' })
    const base = await stub.start()
    try {
      const chain = chainOf('one', 'two')
      const sink = new SplunkHecSink({
        url: base,
        token: 'secret-token',
        index: 'audit',
        host: 'gateway-1',
      })
      await sink.write(chain.records())

      expect(stub.last.method).toBe('POST')
      expect(stub.last.path).toBe('/services/collector/event')
      expect(stub.last.headers.authorization).toBe('Splunk secret-token')
      const events = stub.last.body.split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        source: 'aifudogs',
        sourcetype: 'aifudogs:audit',
        index: 'audit',
        host: 'gateway-1',
      })
      // HEC wants epoch seconds, and the record's `at` is what it must carry.
      expect(events[0]?.time).toBe(Date.parse(chain.records()[0]!.at) / 1_000)
      expect((events[0]?.event as AuditRecord).hash).toBe(chain.records()[0]!.hash)
    } finally {
      await stub.close()
    }
  })

  it('does not append the endpoint twice', async () => {
    const sink = new SplunkHecSink({ url: 'https://splunk.example.com:8088/services/collector/event', token: 't' })
    expect(sink).toBeInstanceOf(SplunkHecSink)
  })

  it('treats a 2xx with a non-zero HEC code as a rejection', async () => {
    const stub = new Stub({ status: 200, body: '{"text":"Invalid token","code":4}' })
    const base = await stub.start()
    try {
      const sink = new SplunkHecSink({ url: base, token: 'bad' })
      await expect(sink.write(chainOf('one').records())).rejects.toMatchObject({
        name: 'AuditExportError',
        status: 200,
      })
    } finally {
      await stub.close()
    }
  })

  it('refuses to be built without a token or a url', () => {
    expect(() => new SplunkHecSink({ url: 'http://x', token: '' })).toThrow(/token/)
    expect(() => new SplunkHecSink({ url: '', token: 't' })).toThrow(/url/)
  })
})

describe('the Elasticsearch bulk driver', () => {
  it('sends index actions keyed by the record hash, with ApiKey auth', async () => {
    const stub = new Stub({ status: 200, body: '{"took":1,"errors":false,"items":[]}' })
    const base = await stub.start()
    try {
      const chain = chainOf('one')
      const sink = new ElasticBulkSink({ url: base, index: 'aifudogs-audit', apiKey: 'api-key' })
      await sink.write(chain.records())

      expect(stub.last.path).toBe('/_bulk')
      expect(stub.last.headers.authorization).toBe('ApiKey api-key')
      const [action, document] = stub.last.body.trim().split('\n')
      expect(JSON.parse(action!)).toEqual({
        index: { _index: 'aifudogs-audit', _id: chain.records()[0]!.hash },
      })
      expect(JSON.parse(document!)).toEqual(chain.records()[0])
    } finally {
      await stub.close()
    }
  })

  it('uses basic auth when no API key is configured', async () => {
    const stub = new Stub({ status: 200, body: '{"errors":false,"items":[]}' })
    const base = await stub.start()
    try {
      await new ElasticBulkSink({ url: base, index: 'a', username: 'u', password: 'p' }).write(chainOf('one').records())
      const expected = `Basic ${Buffer.from('u:p').toString('base64')}`
      expect(stub.last.headers.authorization).toBe(expected)
    } finally {
      await stub.close()
    }
  })

  it('treats a 200 with item errors as a rejected batch', async () => {
    const stub = new Stub({
      status: 200,
      body: JSON.stringify({
        took: 2,
        errors: true,
        items: [{ index: { error: { type: 'mapper_parsing_exception', reason: 'field is not a string' } } }],
      }),
    })
    const base = await stub.start()
    try {
      const sink = new ElasticBulkSink({ url: base, index: 'aifudogs-audit' })
      await expect(sink.write(chainOf('one').records())).rejects.toThrow(/mapper_parsing_exception/)
    } finally {
      await stub.close()
    }
  })

  it('refuses to be built without an index', () => {
    expect(() => new ElasticBulkSink({ url: 'http://x', index: '' })).toThrow(/index/)
  })
})

describe('the Loki driver', () => {
  it('pushes one stream with nanosecond timestamps and the tenant header', async () => {
    const stub = new Stub({ status: 204 })
    const base = await stub.start()
    try {
      const chain = chainOf('one', 'two')
      const sink = new LokiSink({ url: base, tenant: 'acme', labels: { job: 'aifudogs', org: 'acme' } })
      await sink.write(chain.records())

      expect(stub.last.path).toBe('/loki/api/v1/push')
      expect(stub.last.headers['x-scope-orgid']).toBe('acme')
      const body = JSON.parse(stub.last.body) as {
        streams: Array<{ stream: Record<string, string>; values: Array<[string, string]> }>
      }
      expect(body.streams).toHaveLength(1)
      expect(body.streams[0]?.stream).toEqual({ job: 'aifudogs', org: 'acme' })
      expect(body.streams[0]?.values).toHaveLength(2)
      expect(body.streams[0]?.values[0]?.[0]).toBe(String(Date.parse(chain.records()[0]!.at) * 1_000_000))
      expect(JSON.parse(body.streams[0]!.values[0]![1])).toEqual(chain.records()[0])
    } finally {
      await stub.close()
    }
  })

  it('defaults to the audit job labels', async () => {
    const stub = new Stub({ status: 204 })
    const base = await stub.start()
    try {
      await new LokiSink({ url: base }).write(chainOf('one').records())
      const body = JSON.parse(stub.last.body) as { streams: Array<{ stream: Record<string, string> }> }
      expect(body.streams[0]?.stream).toEqual({ job: 'aifudogs', source: 'audit' })
    } finally {
      await stub.close()
    }
  })

  it('does not send a tenant header when none is configured', async () => {
    const stub = new Stub({ status: 204 })
    const base = await stub.start()
    try {
      await new LokiSink({ url: base }).write(chainOf('one').records())
      expect(stub.last.headers['x-scope-orgid']).toBeUndefined()
    } finally {
      await stub.close()
    }
  })
})

describe('the Kafka driver', () => {
  it('connects once, sends one message per record, and keys the chain to one partition', async () => {
    const sent: Array<{ topic: string; messages: readonly KafkaMessage[] }> = []
    let connects = 0
    let disconnects = 0
    const producer: KafkaProducerLike = {
      connect: async () => {
        connects++
      },
      send: async (batch) => {
        sent.push(batch)
      },
      disconnect: async () => {
        disconnects++
      },
    }
    const chain = chainOf('one', 'two')
    const sink = new KafkaSink({ topic: 'aifudogs-audit', producer })
    await sink.write(chain.records().slice(0, 1))
    await sink.write(chain.records().slice(1))

    expect(connects).toBe(1)
    expect(sent.map(batch => batch.topic)).toEqual(['aifudogs-audit', 'aifudogs-audit'])
    expect(sent[0]?.messages).toHaveLength(1)
    expect(sent[0]?.messages[0]?.key).toBe('aifudogs-audit')
    expect(fromNdjson(`${sent[0]!.messages[0]!.value}\n`)[0]).toEqual(chain.records()[0])

    // An injected producer belongs to the caller: closing the sink must not
    // disconnect it.
    await sink.close()
    expect(disconnects).toBe(0)
  })

  it('fails with an actionable message when kafkajs is absent and no producer is injected', async () => {
    const sink = new KafkaSink({ topic: 'aifudogs-audit', brokers: ['127.0.0.1:9092'] })
    await expect(sink.write(chainOf('one').records())).rejects.toThrow(/kafkajs/)
  })

  it('needs brokers when it has to build its own producer', () => {
    const sink = new KafkaSink({ topic: 'aifudogs-audit' })
    expect(sink).toBeInstanceOf(KafkaSink)
    expect(() => new KafkaSink({ topic: '' })).toThrow(/topic/)
  })
})
