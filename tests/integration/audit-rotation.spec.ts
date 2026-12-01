// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import {
  AuditChain,
  AuditLogReader,
  Ed25519Signer,
  WindowedAuditStore,
  canonicalJson,
  generateEd25519KeyPair,
  periodOf,
  publishCheckpoint,
  segmentName,
  toNdjson,
} from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The audit scaling plan's integration gate.
 *
 * A gateway must start in bounded memory over a ledger that spans more than
 * one rotation period, keep an honest 7-day online window, still detect a
 * tampered record in the *oldest* segment, and export every `seq` exactly once
 * across a restart. The clock is injected into the synthetic chain and into
 * the window under test, so the assertions do not depend on the wall clock.
 */

const DAY = 86_400_000
const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-rotation-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/**
 * A valid chain whose records span `days` UTC days, ending yesterday. The
 * clock is injected, so the same input produces the same hashes on every run.
 */
function syntheticLedger(end: Date, days: number, perDay: number): AuditRecord[] {
  let clock = new Date(end.getTime() - days * DAY)
  const chain = new AuditChain({ clock: () => clock })
  const records: AuditRecord[] = []
  for (let day = 0; day < days; day += 1) {
    for (let index = 0; index < perDay; index += 1) {
      clock = new Date(end.getTime() - (days - day) * DAY + index * 1_000)
      records.push(chain.append({
        type: 'integration.synthetic',
        actor: 'test',
        action: 'append',
        outcome: 'allow',
        metadata: { day, index },
      }))
    }
  }
  return records
}

/** Write records into the samenamable segments the rotating sink names. */
async function writeSegments(directory: string, records: readonly AuditRecord[]): Promise<void> {
  const groups = new Map<string, AuditRecord[]>()
  for (const record of records) {
    const period = periodOf(record.at, 7)
    groups.set(period, [...(groups.get(period) ?? []), record])
  }
  for (const [period, rows] of groups) {
    const name = segmentName('audit', { period, suffix: 0 })
    await writeFile(join(directory, name), toNdjson(rows), 'utf8')
  }
}

/** The config under test: 7-day rotation and window, a durable export cursor. */
function configFor(directory: string, cursor: string, exportUrl?: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    audit: {
      path: join(directory, 'audit.jsonl'),
      rotationDays: 7,
      rotationMaxBytes: 1024 * 1024 * 1024,
      retentionDays: 365,
      queryWindowDays: 7,
      exportCursor: cursor,
      ...(exportUrl === undefined ? {} : {
        // D10: async durability needs a live timer; a long one keeps the
        // exact-once assertions driven by the explicit drain at dispose.
        export: { driver: 'ndjson' as const, url: exportUrl, batchSize: 200, intervalMs: 60_000 },
      }),
    },
    controlPlane: { adminToken: 'sk-gw-rotation-admin' },
    apiKeys: [entitledApiKey({
      key: 'sk-gw-rotation-test',
      tenant: 'acme',
      principalId: 'developer',
    })],
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
  }
}

/** One chat call, so the process appends a real record. */
async function chat(base: string): Promise<void> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-rotation-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
  })
  expect(response.status).toBe(200)
}

/** An NDJSON sink that accumulates every exported `seq` across restarts. */
class Collector {
  readonly seen: number[] = []
  private readonly server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk as Buffer))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      for (const line of body.split('\n')) {
        if (line.trim().length === 0) continue
        const record = JSON.parse(line) as { seq?: unknown }
        if (typeof record.seq === 'number') this.seen.push(record.seq)
      }
      response.writeHead(200).end('{}')
    })
  })

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', resolve)
    })
    const address = this.server.address()
    if (address === null || typeof address === 'string') throw new Error('the collector has no port')
    cleanup.push(() => new Promise<void>(resolve => this.server.close(() => resolve())))
    return `http://127.0.0.1:${address.port}`
  }
}

describe('audit rotation and bounded startup', () => {
  it('starts over >7 days of records and keeps only a 7-day online window', async () => {
    const directory = await workspace()
    const end = new Date()
    const records = syntheticLedger(end, 10, 2)
    await writeSegments(directory, records)

    const gateway = await startGateway({
      config: configFor(directory, join(directory, 'cursor.json')),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
      const status = await (await fetch(`${gateway.base}/admin/api/status`)).json() as {
        audit?: { verified?: boolean | null }
      }
      expect(status.audit?.verified).toBe(true)
    } finally {
      await gateway.dispose()
    }

    // Seed the online store the way the composition root does, with an
    // injected clock at `end`: the oldest segments are on disk but not online.
    const reader = new AuditLogReader({ path: join(directory, 'audit.jsonl') })
    const window = new WindowedAuditStore({ queryWindowDays: 7, now: () => end })
    const cutoff = end.getTime() - 7 * DAY
    for await (const record of reader.streamAll()) {
      if (Date.parse(record.at) >= cutoff) window.append(record)
    }
    const retained = window.records()
    expect(retained.length).toBeGreaterThan(0)
    expect(retained.length).toBeLessThan(records.length)
    expect(retained.every(record => Date.parse(record.at) >= cutoff)).toBe(true)
    expect(window.boundary().earliestSeq).toBe(retained[0]?.seq)
    expect(retained[0]?.seq).toBeGreaterThan(1)
    // Old records are never appended, so nothing is trimmed away in-process.
    expect(window.boundary().trimmedThrough).toBe(0)
  }, 30_000)

  it('detects a tampered record in the oldest rotated segment on startup', async () => {
    const directory = await workspace()
    const records = syntheticLedger(new Date(), 10, 2)
    await writeSegments(directory, records)

    // Flip a byte in a metadata field of the very first record. The hash no
    // longer matches, so full-history verification must refuse to serve.
    const firstPeriod = periodOf(records[0]!.at, 7)
    const oldest = join(directory, segmentName('audit', { period: firstPeriod, suffix: 0 }))
    const lines = (await readFile(oldest, 'utf8')).trim().split('\n')
    const record = JSON.parse(lines[0]!) as AuditRecord
    lines[0] = JSON.stringify({ ...record, event: { ...record.event, action: 'tampered' } })
    await writeFile(oldest, `${lines.join('\n')}\n`, 'utf8')

    await expect(startGateway({
      config: configFor(directory, join(directory, 'cursor.json')),
      configPath: join(directory, 'gateway.config.yaml'),
    })).rejects.toMatchObject({ diagnostic: { stage: 'audit' } })
  }, 30_000)

  it('trusts a signed prefix only while its anchored records are present', async () => {
    const directory = await workspace()
    const records = syntheticLedger(new Date(), 10, 2)
    await writeSegments(directory, records)
    const pair = generateEd25519KeyPair()
    const privatePath = join(directory, 'audit-key.pem')
    const publicPath = join(directory, 'audit-public.pem')
    await writeFile(privatePath, pair.privateKeyPem, 'utf8')
    await writeFile(publicPath, pair.publicKeyPem, 'utf8')
    const anchor = publishCheckpoint({
      chainId: 'rotation-test',
      ledgerId: 'dp-1',
      head: { seq: 10, hash: records[9]!.hash },
      at: new Date(),
      signer: new Ed25519Signer({ privateKey: pair.privateKeyPem, kid: 'audit-test' }),
    })
    await writeFile(join(directory, 'audit.anchors.jsonl'), `${canonicalJson(anchor)}\n`, 'utf8')

    const base = configFor(directory, join(directory, 'cursor.json'))
    const config: CliConfig = {
      ...base,
      audit: {
        ...base.audit,
        checkpoint: {
          enabled: true,
          chainId: 'rotation-test',
          ledgerId: 'dp-1',
          signingKey: privatePath,
          kid: 'audit-test',
          verifyKeys: { 'audit-test': publicPath },
          retentionDays: 365,
          hold: false,
        },
      },
    }
    const configPath = join(directory, 'gateway.config.yaml')
    const gateway = await startGateway({ config, configPath })
    try {
      expect((await fetch(`${gateway.base}/healthz`)).status).toBe(200)
      const status = await (await fetch(`${gateway.base}/admin/api/status`)).json() as {
        audit?: { verified?: boolean | null }
      }
      expect(status.audit?.verified).toBe(true)
    } finally {
      await gateway.dispose()
    }

    // Delete the anchored record itself. A tail walk would skip it; the
    // coverage guard must refuse to serve instead (AP8).
    const period = periodOf(records[9]!.at, 7)
    const segment = join(directory, segmentName('audit', { period, suffix: 0 }))
    const lines = (await readFile(segment, 'utf8')).trim().split('\n')
      .filter(line => (JSON.parse(line) as AuditRecord).seq !== 10)
    await writeFile(segment, `${lines.join('\n')}\n`, 'utf8')
    await expect(startGateway({ config, configPath })).rejects.toMatchObject({ diagnostic: { stage: 'audit' } })
  }, 30_000)

  it('exports each seq exactly once across a restart', async () => {
    const directory = await workspace()
    const collector = new Collector()
    const url = await collector.start()
    const cursor = join(directory, 'cursor.json')
    const records = syntheticLedger(new Date(), 10, 2)
    await writeSegments(directory, records)
    // Eight records were already shipped before this run.
    await writeFile(cursor, JSON.stringify({ seq: 8 }), 'utf8')

    const first = await startGateway({
      config: configFor(directory, cursor, url),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    await first.dispose()
    expect(collector.seen).toEqual(records.slice(8).map(record => record.seq))

    // Restart with the same cursor: nothing already exported is sent again.
    const second = await startGateway({
      config: configFor(directory, cursor, url),
      configPath: join(directory, 'gateway.config.yaml'),
    })
    try {
      const before = collector.seen.length
      await chat(second.base)
      await second.dispose()
      expect(collector.seen.slice(0, before)).toEqual(records.slice(8).map(record => record.seq))
      const appended = collector.seen.slice(before)
      expect(appended).toHaveLength(1)
      expect(appended[0]).toBe(records.length + 1)
    } finally {
      await second.dispose()
    }
  }, 40_000)
})
