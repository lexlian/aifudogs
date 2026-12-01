// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  ElasticBulkSink,
  LokiSink,
  SplunkHecSink,
  exportToSink,
  fromNdjson,
} from '@aifudogs/gateway-audit'
import type { AuditRecord, AuditSink } from '@aifudogs/gateway-audit'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * SIEM export, end to end.
 *
 * The conformance test in the audit package proves each driver against a stub.
 * This one proves the thing an auditor cares about: the records a **live
 * gateway** wrote — real event, real hash, real order — reach a SIEM in each
 * vendor's wire format, without the exporter touching or re-deriving them.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-siem-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** A config with the chain on and one mock model. */
function configFor(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    audit: { mode: 'metadata_only' },
    apiKeys: [entitledApiKey({ key: 'sk-gw-siem-test', tenant: 'acme', principalId: 'developer', })],
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
  }
}

/** One chat request against a running gateway. */
async function chat(base: string, prompt: string): Promise<void> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-siem-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: prompt }] }),
  })
  expect(response.status).toBe(200)
}

/** Read the chain once it holds at least `count` records. */
async function chainOf(directory: string, count: number): Promise<AuditRecord[]> {
  const deadline = Date.now() + 5_000
  for (;;) {
    try {
      const records = fromNdjson(await readFile(join(directory, 'audit.jsonl'), 'utf8'))
      if (records.length >= count) return records
    } catch {
      // the file arrives with the first record
    }
    if (Date.now() > deadline) throw new Error(`the chain did not reach ${String(count)} record(s)`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** A stub SIEM that records the bodies it was sent. */
class StubSiem {
  readonly bodies: string[] = []
  readonly paths: string[] = []
  private readonly server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      this.bodies.push(Buffer.concat(chunks).toString('utf8'))
      this.paths.push(request.url ?? '')
      response.statusCode = this.status
      response.setHeader('content-type', 'application/json')
      response.end(this.answer)
    })
  })

  /**
   * @param status - the status to answer.
   * @param answer - the body to answer.
   */
  constructor(private readonly status: number, private readonly answer: string) {}

  /** Start the stub and return its base URL. */
  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('the stub has no port')
    return `http://127.0.0.1:${address.port}`
  }

  /** Stop the stub. */
  async close(): Promise<void> {
    this.server.closeAllConnections()
    await new Promise<void>((resolve, reject) => {
      this.server.close(error => (error === undefined ? resolve() : reject(error)))
    })
  }
}

describe('SIEM export from a live gateway', () => {
  it('delivers the chain the gateway wrote to Splunk, Elasticsearch, and Loki', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.json'),
    })
    cleanup.push(() => gateway.dispose())

    await chat(gateway.base, 'the first prompt')
    await chat(gateway.base, 'the second prompt')

    const records = await chainOf(directory, 2)
    expect(records.map(record => record.seq)).toEqual([1, 2])

    const splunk = new StubSiem(200, '{"text":"Success","code":0}')
    const elastic = new StubSiem(200, '{"took":1,"errors":false,"items":[]}')
    const loki = new StubSiem(204, '')
    const bases = await Promise.all([splunk.start(), elastic.start(), loki.start()])
    cleanup.push(async () => {
      await splunk.close()
      await elastic.close()
      await loki.close()
    })

    const sinks: ReadonlyArray<{ name: string; sink: AuditSink }> = [
      { name: 'splunk', sink: new SplunkHecSink({ url: bases[0]!, token: 'hec-token' }) },
      { name: 'elastic', sink: new ElasticBulkSink({ url: bases[1]!, index: 'aifudogs-audit' }) },
      { name: 'loki', sink: new LokiSink({ url: bases[2]!, labels: { job: 'aifudogs', org: 'acme' } }) },
    ]
    for (const entry of sinks) {
      expect(await exportToSink(entry.sink, records, { batchSize: 1 }), entry.name).toBe(records.length)
    }

    // Splunk: one HEC event per record, envelope included, the record verbatim.
    expect(splunk.paths).toEqual(['/services/collector/event', '/services/collector/event'])
    const hec = splunk.bodies.map(body => JSON.parse(body) as {
      sourcetype: string
      source: string
      event: AuditRecord
      time: number
    })
    expect(hec.map(entry => entry.event.seq)).toEqual([1, 2])
    expect(hec[0]).toMatchObject({ sourcetype: 'aifudogs:audit', source: 'aifudogs' })
    expect(hec[0]!.event).toEqual(records[0])
    expect(hec[0]!.time).toBe(Date.parse(records[0]!.at) / 1_000)
    // The event is the gateway's, not a placeholder.
    expect(hec[0]!.event.event.action.length).toBeGreaterThan(0)

    // Elasticsearch: action + document pairs keyed by the record hash.
    expect(elastic.paths).toEqual(['/_bulk', '/_bulk'])
    for (const [index, body] of elastic.bodies.entries()) {
      const [action, document] = body.trim().split('\n')
      expect(JSON.parse(action!)).toEqual({
        index: { _index: 'aifudogs-audit', _id: records[index]!.hash },
      })
      expect(JSON.parse(document!)).toEqual(records[index])
    }

    // Loki: one stream per batch, nanosecond timestamps, the record as the line.
    expect(loki.paths).toEqual(['/loki/api/v1/push', '/loki/api/v1/push'])
    for (const [index, body] of loki.bodies.entries()) {
      const push = JSON.parse(body) as {
        streams: Array<{ stream: Record<string, string>; values: Array<[string, string]> }>
      }
      expect(push.streams[0]?.stream).toEqual({ job: 'aifudogs', org: 'acme' })
      expect(push.streams[0]?.values[0]?.[0]).toBe(String(Date.parse(records[index]!.at) * 1_000_000))
      expect(JSON.parse(push.streams[0]!.values[0]![1])).toEqual(records[index])
    }
  }, 30_000)
})
