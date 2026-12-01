// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditExportError,
  MemorySink,
  NdjsonHttpSink,
  exportToSink,
  fromNdjson,
  streamNdjsonFile,
} from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { event, fixedClock } from './helpers.ts'

/** The sink receives the exported events in order, as NDJSON. */

interface Received {
  readonly contentType: string | undefined
  readonly body: string
}

interface Receiver {
  readonly url: string
  readonly received: Received[]
  close(): Promise<void>
}

/**
 * Start an in-process HTTP receiver on an ephemeral loopback port.
 * @param status - the status it answers with.
 * @returns the URL, the captured requests, and a closer.
 */
async function receiver(status = 204): Promise<Receiver> {
  const received: Received[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
    })
    request.on('end', () => {
      received.push({
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      response.statusCode = status
      response.end()
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })

  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the test receiver has no port')

  return {
    url: `http://127.0.0.1:${address.port}/audit`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close(error => (error === undefined ? resolve() : reject(error)))
      }),
  }
}

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

describe('SIEM export', () => {
  it('delivers the exported events to a local receiver, in ledger order', async () => {
    const chain = chainOf('one', 'two', 'three')
    const target = await receiver()

    try {
      await new NdjsonHttpSink({ url: target.url }).write(chain.records())
    } finally {
      await target.close()
    }

    expect(target.received).toHaveLength(1)
    const request = target.received[0]
    expect(request?.contentType).toBe('application/x-ndjson')

    const delivered = fromNdjson(request?.body ?? '')
    expect(delivered.map(record => record.seq)).toEqual([1, 2, 3])
    expect(delivered).toEqual(chain.records())
  })

  it('delivers in batches while preserving order', async () => {
    const chain = chainOf('one', 'two', 'three')
    const sink = new MemorySink()

    const delivered = await exportToSink(sink, chain.records(), { batchSize: 2 })

    expect(delivered).toBe(3)
    expect(sink.batches.map(batch => batch.map(record => record.seq))).toEqual([[1, 2], [3]])
    expect(sink.delivered.map(record => record.seq)).toEqual([1, 2, 3])
  })

  it('sends nothing for an empty batch', async () => {
    let calls = 0
    const sink = new NdjsonHttpSink({
      url: 'http://127.0.0.1:1/audit',
      fetch: () => {
        calls++
        return Promise.resolve({ ok: true, status: 200 })
      },
    })

    await sink.write([])

    expect(calls).toBe(0)
  })

  it('fails loudly when the receiver rejects the batch', async () => {
    const chain = chainOf('one')
    const target = await receiver(500)
    const sink = new NdjsonHttpSink({ url: target.url })

    try {
      const attempt = sink.write(chain.records())
      await expect(attempt).rejects.toBeInstanceOf(AuditExportError)
      await expect(attempt).rejects.toMatchObject({ status: 500 })
    } finally {
      await target.close()
    }
  })

  it('streams nothing from a ledger that does not exist yet', async () => {
    // A deferred writer can leave the file absent for a few milliseconds after
    // the first request. Verification must see an empty chain, not a 500.
    const seen: AuditRecord[] = []
    for await (const record of streamNdjsonFile(join(tmpdir(), `aifudogs-missing-${randomUUID()}.jsonl`))) {
      seen.push(record)
    }
    expect(seen).toEqual([])
  })

  it('rejects a non-positive batch size', async () => {
    const sink = new MemorySink()
    await expect(exportToSink(sink, chainOf('one').records(), { batchSize: 0 })).rejects.toThrow(RangeError)
  })
})
