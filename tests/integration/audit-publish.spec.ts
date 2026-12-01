// SPDX-License-Identifier: Apache-2.0
import { createServer } from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { AuditChain, JsonlAnchorStore, fromNdjson, streamNdjsonFile, toNdjson } from '@aifudogs/gateway-audit'
import { runServe, startGateway } from '../../packages/cli/src/serve.ts'
import { derivedAuditEvidenceOf, startControlPlane, SqlAuditHighWaterMark, SqlAuditWitness } from '../../packages/cli/src/control.ts'
import { SqliteDatabase, verifyAuditChain } from '@aifudogs/gateway-control'
import type { AuditChainSource } from '@aifudogs/gateway-control'
import type { HighWaterMark } from '@aifudogs/gateway-audit'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'
import type { ControlPlaneConfig } from '../../packages/cli/src/control.ts'
import { eventually } from './helpers/eventually.ts'

/**
 * Checkpoint publication and SIEM export, end to end (D58).
 *
 * Before this wiring, a deployment could run for a year and the control plane's
 * verify route would still answer `truncation: unknown`: nothing published an
 * anchor, and nothing shipped the chain anywhere. This test closes that loop
 * with the real processes:
 *
 * 1. a live gateway anchors its chain on the configured cadence, signed with a
 *    real Ed25519 key, and ships every record to a stub Splunk HEC;
 * 2. the control plane, configured with the same ledger and anchor paths and
 *    the public key, verifies the chain and reports `truncation: none` with a
 *    **verified signature**;
 * 3. deleting the tail of the ledger is detected against the published anchor.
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
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-publish-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** A small durable ledger for the verifier-only cases. */
async function ledgerOf(directory: string, count: number): Promise<{ path: string }> {
  const chain = new AuditChain({ clock: () => new Date('2026-11-19T00:00:00.000Z') })
  for (let index = 1; index <= count; index++) {
    chain.append({
      type: 'request.completed',
      actor: `u.${index}`,
      action: 'chat.complete',
      requestId: `req_${index}`,
      at: new Date(Date.UTC(2026, 10, 19, 0, 0, index)).toISOString(),
    })
  }
  const path = join(directory, 'hwm-ledger.jsonl')
  await writeFile(path, toNdjson(chain.records()))
  return { path }
}

/** A stub Splunk HEC that keeps the events it was sent. */
class StubHec {
  readonly bodies: string[] = []
  private readonly server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      return undefined
    })
    request.on('end', () => {
      this.bodies.push(Buffer.concat(chunks).toString('utf8'))
      response.statusCode = 200
      response.setHeader('content-type', 'application/json')
      response.end('{"text":"Success","code":0}')
    })
  })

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

/** One chat request against a running gateway. */
async function chat(base: string, prompt: string): Promise<void> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-publish-test' },
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: prompt }] }),
  })
  expect(response.status).toBe(200)
}

/** The verify verdict, as the console reads it. */
async function verifyOf(controlBase: string, token: string): Promise<{
  valid: boolean
  integrity: string
  truncation: string
  checked: number
  reason?: string
  checkpoint: { seq: number; signatureVerified: boolean } | null
}> {
  const response = await fetch(`${controlBase}/admin/api/admin/audit/verify`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ chainId: 'default' }),
  })
  expect(response.status).toBe(200)
  return await response.json() as never
}

/**
 * Start both planes the way `aifudogs serve` does. The banner is the only test
 * hook: it names both listeners without adding a production callback.
 */
async function startEmbedded(config: CliConfig, configPath: string): Promise<{
  gatewayBase: string
  controlBase: string
  stop: () => Promise<void>
}> {
  const lines: string[] = []
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '))
  })
  const running = runServe({ config, configPath })
  const stop = async (): Promise<void> => {
    process.emit('SIGINT')
    await running
    spy.mockRestore()
  }
  try {
    await eventually(() => lines.some(line => line.startsWith('aifudogs control plane on ')), { label: 'control banner', timeoutMs: 10_000 })
    await eventually(() => lines.some(line => line.includes('/v1/chat/completions')), { label: 'data-plane banner', timeoutMs: 10_000 })
  } catch (error) {
    process.emit('SIGINT')
    await running.catch(() => undefined)
    spy.mockRestore()
    throw error
  }
  const controlLine = lines.find(line => line.startsWith('aifudogs control plane on '))!
  const chatLine = lines.find(line => line.includes('/v1/chat/completions'))!
  return {
    controlBase: controlLine.slice('aifudogs control plane on '.length),
    gatewayBase: /http:\/\/127\.0\.0\.1:\d+/.exec(chatLine)![0]!,
    stop,
  }
}

/** A real Ed25519 pair on disk, written where config.ts expects it. */
async function keyPair(directory: string): Promise<{ privatePath: string; publicPath: string }> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privatePath = join(directory, 'audit-key.pem')
  const publicPath = join(directory, 'audit-public.pem')
  await writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString())
  await writeFile(publicPath, publicKey.export({ type: 'spki', format: 'pem' }).toString())
  return { privatePath, publicPath }
}

describe('checkpoint publication and SIEM export (D58)', () => {
  it('anchors, ships, verifies, and detects a truncated tail', async () => {
    const directory = await workspace()
    const ledger = join(directory, 'audit.jsonl')
    const anchors = join(directory, 'audit.anchors.jsonl')
    const keyPath = join(directory, 'audit-key.pem')

    // A real signing key: the anchor is only worth anything if the verifier can
    // check who published it.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
    await writeFile(keyPath, privatePem)

    const hec = new StubHec()
    const hecUrl = await hec.start()
    cleanup.push(() => hec.close())

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: 'sk-gw-publish-test', tenant: 'acme', principalId: 'developer', })],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
      audit: {
        mode: 'metadata_only',
        checkpoint: {
          chainId: 'default',
          ledgerId: 'dp-1',
          anchors,
          signingKey: keyPath,
          kid: 'k1',
          // Every record, so the test does not have to append 1,000.
          everyRecords: 1,
          // An independent witness copy in the control plane's database: only
          // a witnessed anchor can yield valid:true (D7).
          witness: { database: join(directory, 'control.sqlite') },
        },
        // D10: async durability ships on a timer, not on the request path.
        export: { driver: 'splunk', url: hecUrl, token: 'hec-token', batchSize: 1, intervalMs: 10 },
      },
    }
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => gateway.dispose())

    await chat(gateway.base, 'the first prompt')
    await chat(gateway.base, 'the second prompt')

    // The chain, the anchors and the SIEM all have to see two records.
    const store = new JsonlAnchorStore(anchors)
    await eventually(async () => (await store.read('default')).length === 2, { label: 'two anchors' })
    await eventually(() => hec.bodies.length === 2, { label: 'two HEC requests' })

    const published = await store.read('default')
    expect(published.map(anchor => anchor.seq)).toEqual([1, 2])
    expect(published[0]?.prev).toBeUndefined()
    expect(published[1]?.prev).toEqual({ seq: 1, hash: published[0]!.hash })
    expect(published[1]?.ledgerId).toBe('dp-1')
    expect(published[1]?.kid).toBe('k1')
    expect(published[1]?.signature).toBeDefined()

    const events = hec.bodies.map(body => (JSON.parse(body) as { event: { seq: number } }).event)
    expect(events.map(event => event.seq)).toEqual([1, 2])

    // The control plane reads the same ledger and anchors and verifies.
    const adminToken = 'publish-admin'
    const controlConfig: CliConfig = {
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken,
        audit: {
          chains: [{ id: 'default', ledgerId: 'dp-1', ledger, anchors }],
          defaultChainId: 'default',
          keyring: { k1: publicPem },
          witness: true,
        },
      } as ControlPlaneConfig,
    }
    const control = await startControlPlane({ config: controlConfig, configPath: join(directory, 'control.json') })
    cleanup.push(() => control.dispose())

    const verify = async (): Promise<{
      valid: boolean
      integrity: string
      truncation: string
      checked: number
      checkpoint: { anchor: string; signatureVerified: boolean } | null
    }> => {
      const response = await fetch(`${control.base}/admin/api/admin/audit/verify`, {
        method: 'POST',
        headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ chainId: 'default' }),
      })
      expect(response.status).toBe(200)
      return await response.json() as never
    }

    const intact = await verify()
    expect(intact).toMatchObject({
      valid: true,
      integrity: 'verified',
      truncation: 'none',
      checked: 2,
    })
    expect(intact.checkpoint).toMatchObject({ anchor: 'checkpoint', signatureVerified: true })

    // Remove the last record: the prefix still verifies, so only the anchor
    // can tell that the tail is gone.
    const records = fromNdjson(await readFile(ledger, 'utf8'))
    expect(records).toHaveLength(2)
    await writeFile(ledger, `${JSON.stringify(records[0])}\n`)

    const truncated = await verify()
    expect(truncated.integrity).toBe('verified')
    expect(truncated.truncation).toBe('detected')
    expect(truncated.valid).toBe(false)
    expect(truncated.checked).toBe(1)
  }, 60_000)

  it('derives the verify chain from the data plane in embedded mode', async () => {
    const directory = await workspace()
    const anchors = join(directory, 'audit.anchors.jsonl')
    const { privatePath, publicPath } = await keyPair(directory)

    // No `controlPlane.audit` at all: the data plane's checkpoint settings are
    // the only chain declaration. The embedded control plane must hand them off.
    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: 'sk-gw-publish-test', tenant: 'acme', principalId: 'developer' })],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
      audit: {
        checkpoint: {
          chainId: 'default',
          ledgerId: 'dp-embedded',
          anchors,
          signingKey: privatePath,
          kid: 'k1',
          everyRecords: 1,
          verifyKeys: { k1: publicPath },
          // The embedded control plane derives its witness flag from this.
          witness: { database: join(directory, 'control.sqlite') },
        },
      },
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken: 'embed-admin',
      } as ControlPlaneConfig,
    }
    const embedded = await startEmbedded(config, join(directory, 'gateway.config.yaml'))
    try {
      await chat(embedded.gatewayBase, 'embedded one')
      await chat(embedded.gatewayBase, 'embedded two')

      await eventually(
        async () => (await verifyOf(embedded.controlBase, 'embed-admin')).checkpoint?.seq === 2,
        { label: 'a derived, anchored verdict' },
      )
      const verdict = await verifyOf(embedded.controlBase, 'embed-admin')
      expect(verdict).toMatchObject({
        valid: true,
        integrity: 'verified',
        truncation: 'none',
        checked: 2,
      })
      expect(verdict.checkpoint).toMatchObject({ anchor: 'checkpoint', signatureVerified: true })
    } finally {
      await embedded.stop()
    }
  }, 60_000)

  it('keeps an explicit chain config over the derived one and stays 501 when neither exists', () => {
    const directory = join(tmpdir(), `aifudogs-precedence-${process.pid}`)
    const explicit: ControlPlaneConfig['audit'] = {
      chains: [{
        id: 'explicit',
        ledger: join(directory, 'missing.ndjson'),
        anchors: join(directory, 'missing-anchors.ndjson'),
      }],
      defaultChainId: 'explicit',
    }
    const config: CliConfig = {
      dataDir: directory,
      // Deliberately invalid checkpoint config: deriving would throw. An
      // explicit chain wins before the data plane section is read at all.
      audit: { checkpoint: { chainId: 'derived', anchors: join(directory, 'anchors.ndjson') } },
      controlPlane: { audit: explicit } as ControlPlaneConfig,
    }
    const path = join(directory, 'gateway.config.yaml')
    expect(derivedAuditEvidenceOf(config, path)).toBe(explicit)
    expect(derivedAuditEvidenceOf({ dataDir: directory }, path)).toBeUndefined()
  })

  it('fails verification after a full data-plane rewrite when the witness survives', async () => {
    const directory = await workspace()
    const ledger = join(directory, 'audit.jsonl')
    const anchors = join(directory, 'audit.anchors.jsonl')
    const controlDb = join(directory, 'control.sqlite')
    const { privatePath, publicPath } = await keyPair(directory)

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      accessPolicy: { authority: 'control-db', org: 'acme' },
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: 'sk-gw-publish-test', tenant: 'acme', principalId: 'developer' })],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
      audit: {
        checkpoint: {
          chainId: 'default',
          ledgerId: 'dp-tamper',
          anchors,
          signingKey: privatePath,
          kid: 'k1',
          everyRecords: 1,
          verifyKeys: { k1: publicPath },
          // Separate credential domain: the verifier reads this DB, not the
          // ledger-adjacent anchor log or high-water mark the attacker rewrites.
          witness: { database: controlDb },
        },
      },
      controlPlane: {
        host: '127.0.0.1',
        port: 0,
        adminToken: 'tamper-admin',
      } as ControlPlaneConfig,
    }
    const embedded = await startEmbedded(config, join(directory, 'gateway.config.yaml'))
    try {
      await chat(embedded.gatewayBase, 'tamper one')
      await chat(embedded.gatewayBase, 'tamper two')
      await eventually(
        async () => (await verifyOf(embedded.controlBase, 'tamper-admin')).checkpoint?.seq === 2,
        { label: 'a witnessed verdict' },
      )

      // Full data-plane filesystem compromise: records, the local anchor log
      // and the local high-water mark all say "seq 1" now.
      const records = fromNdjson(await readFile(ledger, 'utf8'))
      expect(records).toHaveLength(2)
      await writeFile(ledger, `${JSON.stringify(records[0])}\n`)
      const localAnchors = (await readFile(anchors, 'utf8')).trim().split('\n')
      expect(localAnchors).toHaveLength(2)
      await writeFile(anchors, `${localAnchors[0]}\n`)
      await writeFile(
        join(directory, 'audit.high-water-mark.json'),
        JSON.stringify({ default: { seq: 1, hash: records[0]!.hash } }),
      )

      const verdict = await verifyOf(embedded.controlBase, 'tamper-admin')
      expect(verdict).toMatchObject({
        valid: false,
        integrity: 'verified',
        truncation: 'detected',
        checked: 1,
      })
      expect(verdict.checkpoint).toMatchObject({ seq: 2, signatureVerified: true })

      // The witness copy and the verifier's mark still name seq 2.
      const database = new SqliteDatabase(controlDb)
      try {
        expect(await new SqlAuditWitness(database).latest('default')).toMatchObject({ seq: 2 })
        expect(await new SqlAuditHighWaterMark(database).read('default')).toMatchObject({ seq: 2 })
      } finally {
        await database.close()
      }
    } finally {
      await embedded.stop()
    }
  }, 60_000)

  // D7 — the same evidence with no witness copy must not be green, even with a
  // valid signature and a matching keyring. The local anchor is a diagnostic.
  it('reports a local-only anchor as not valid through the real route', async () => {
    const directory = await workspace()
    const ledger = join(directory, 'audit.jsonl')
    const anchors = join(directory, 'audit.anchors.jsonl')
    const { privatePath, publicPath } = await keyPair(directory)

    const config: CliConfig = {
      host: '127.0.0.1',
      port: 0,
      dataDir: directory,
      ledger: join(directory, 'usage.jsonl'),
      apiKeys: [entitledApiKey({ key: 'sk-gw-publish-test', tenant: 'acme', principalId: 'developer' })],
      models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
      audit: {
        checkpoint: {
          chainId: 'default',
          ledgerId: 'dp-local',
          anchors,
          signingKey: privatePath,
          kid: 'k1',
          everyRecords: 1,
          verifyKeys: { k1: publicPath },
          // No `witness`: the anchor stays in the producer-adjacent log.
        },
      },
    }
    const gateway = await startGateway({ config, configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => gateway.dispose())
    await chat(gateway.base, 'local only one')
    await eventually(async () => (await new JsonlAnchorStore(anchors).read('default')).length === 1, { label: 'a local anchor' })

    const adminToken = 'local-admin'
    const control = await startControlPlane({
      config: {
        dataDir: directory,
        accessPolicy: { authority: 'control-db', org: 'acme' },
        controlPlane: {
          host: '127.0.0.1',
          port: 0,
          adminToken,
          audit: {
            chains: [{ id: 'default', ledgerId: 'dp-local', ledger, anchors }],
            defaultChainId: 'default',
            keyring: { k1: await readFile(publicPath, 'utf8') },
            // No `witness: true`: this is the local-only profile.
          },
        } as ControlPlaneConfig,
      },
      configPath: join(directory, 'control.json'),
    })
    cleanup.push(() => control.dispose())

    const response = await fetch(`${control.base}/admin/api/admin/audit/verify`, {
      method: 'POST',
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ chainId: 'default' }),
    })
    expect(response.status).toBe(200)
    const verdict = await response.json() as {
      valid: boolean
      integrity: string
      truncation: string
      reason?: string
      checkpoint: { anchor: string; seq: number; signatureVerified: boolean } | null
      warning?: string
    }
    expect(verdict).toMatchObject({
      valid: false,
      integrity: 'verified',
      truncation: 'unknown',
      reason: 'no-witness',
    })
    expect(verdict.checkpoint).toMatchObject({ anchor: 'checkpoint', seq: 1, signatureVerified: true })
    expect(verdict.warning).toContain('local-only')
  }, 60_000)

  it('fails closed when the witness anchor cannot be read', async () => {
    const source: AuditChainSource = {
      chainId: 'default',
      records: async function* () { /* an unreadable anchor is never "no anchor" */ },
      checkpoint: () => Promise.reject(new Error('witness database is offline')),
    }
    const verdict = await verifyAuditChain(source)
    expect(verdict).toMatchObject({
      valid: false,
      integrity: 'unknown',
      truncation: 'unknown',
      reason: 'evidence-unavailable',
    })
  })

  it('refuses a head that rolls the verifier high-water mark back', async () => {
    const directory = await workspace()
    const { path: ledgerPath } = await ledgerOf(directory, 3)
    const recorded: HighWaterMark = {
      read: async () => ({ seq: 4, hash: '0'.repeat(64) }),
      observe: async () => 'rollback',
    }
    const source: AuditChainSource = {
      chainId: 'default',
      records: () => streamNdjsonFile(ledgerPath),
      checkpoint: () => Promise.resolve(undefined),
      highWaterMark: recorded,
    }
    const verdict = await verifyAuditChain(source)
    expect(verdict).toMatchObject({
      valid: false,
      reason: 'high-water-rollback',
      integrity: 'unknown',
      truncation: 'unknown',
    })
  })
})
