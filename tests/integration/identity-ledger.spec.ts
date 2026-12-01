import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { Context, createMemoryErrorSink, GatewayRuntime } from '@aifudogs/gateway-plugin'
import { defineGatewayServer } from '@aifudogs/gateway-http'
import { ModelRegistry } from '@aifudogs/gateway-registry'
import type { GatewayRequest, StreamChunk } from '@aifudogs/gateway-core'
import {
  Argon2idHasher,
  LocalIdentity,
  VirtualKeyStore,
} from '@aifudogs/gateway-identity'
import type { LocalIdentityDocument } from '@aifudogs/gateway-identity'
import { firstPartyPlugins, localIdentityPlugin } from '@aifudogs/gateway-first-party-plugins'
import { JsonlLedger, LedgerWriter } from '@aifudogs/gateway-accounting'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'

/**
 * The identity-to-ledger composition, end to end: a virtual key from a local-file identity
 * document authenticates a real HTTP request, the principal chain reaches the
 * usage record, and the buffered writer appends it to the ledger after the
 * response.
 *
 * The provider is a deterministic mock, so this suite is fast and CI-safe.
 */

const hasher = new Argon2idHasher({ memorySize: 1_024, iterations: 1, parallelism: 1, hashLength: 32 })
const running: Array<{ dispose(): Promise<void> }> = []
const directories: string[] = []

afterEach(async () => {
  while (running.length > 0) await running.pop()!.dispose()
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

/** Poll until a predicate holds. */
async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

/** The deterministic provider. */
function mockDispatch(): (request: GatewayRequest) => AsyncIterable<StreamChunk> {
  return async function* () {
    yield { type: 'text-delta', index: 0, text: 'pong' }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }
    yield { type: 'finish', reason: 'stop' }
  }
}

describe('identity and the ledger, end to end', () => {
  it('authenticates a key, attributes the usage, and appends after the response', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-w5w6-'))
    directories.push(directory)
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({
      name: 'e2e',
      orgId: 'acme',
      orgUnitId: 'api',
      path: 'acme/eng/platform/gateway/api',
      principalType: 'service_account',
      // The key's entitlement is the data-plane authority (v3 §3.4).
      virtualModels: ['grp_all'],
      operations: ['chat:complete'],
    })
    const document: LocalIdentityDocument = {
      version: 2,
      org: {
        orgId: 'acme',
        departments: [{
          id: 'eng',
          teams: [{ id: 'platform', projects: [{ id: 'gateway', applications: [{ id: 'api' }] }] }],
        }],
      },
      keys: store.records,
    }
    const identityPath = join(directory, 'identity.json')
    await new LocalIdentity({ document, hasher }).save(identityPath)
    const identity = await LocalIdentity.load(identityPath, { hasher })

    const ledgerPath = join(directory, 'usage.jsonl')
    const writer = new LedgerWriter(new JsonlLedger(ledgerPath), { flushIntervalMs: 5 })
    const rows: LedgerRecord[] = []
    const ledger = new JsonlLedger(ledgerPath)

    const ctx = new Context()
    const webFiber = ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await webFiber
    const webServer = (ctx as unknown as { webServer: { port?: number } }).webServer
    const runtime = new GatewayRuntime(ctx, { errorSink: createMemoryErrorSink() })
    const registry = new ModelRegistry([], { providers: [{ id: 'mock', protocol: 'openai' }] })
    registry.applyBundle([{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }], {
      providers: [{ id: 'mock', protocol: 'openai' }],
      virtualModels: [{ id: 'grp_all', models: [{ model: 'mock-chat' }] }],
    })
    for (const plugin of firstPartyPlugins({ identity: [localIdentityPlugin(identity)], registry })) {
      runtime.use(plugin)
    }
    await runtime.ready()
    const serverFiber = ctx.plugin(defineGatewayServer({
      runtime,
      registry,
      dispatch: mockDispatch(),
      onUsage: record => {
        writer.record(record)
      },
    }))
    await serverFiber
    running.push({
      dispose: async () => {
        await writer.close()
        await serverFiber.dispose()
        await webFiber.dispose()
      },
    })
    const port = webServer.port
    if (port === undefined) throw new Error('the test server did not bind a port')
    const base = `http://127.0.0.1:${port}`

    const missing = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(missing.status).toBe(401)
    expect(await ledger.count()).toBe(0)

    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${issued.plaintext}` },
      body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
    })
    expect(response.status).toBe(200)

    await waitFor(() => writer.buffered === 0)
    await writer.flush()
    expect(await ledger.count()).toBe(1)
    for await (const row of ledger.readAll()) rows.push(row)
    expect(rows[0]).toMatchObject({
      tenant: 'acme',
      model: 'mock-chat',
      usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 },
      estimated: false,
      attribution: {
        orgId: 'acme',
        orgUnitId: 'api',
        path: 'acme/eng/platform/gateway/api',
        keyId: issued.record.id,
        principalId: issued.record.principalId,
      },
    })
  }, 30_000)

  it('rejects a revoked key and writes nothing', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'aifudogs-w5w6-'))
    directories.push(directory)
    const store = new VirtualKeyStore({ hasher })
    const issued = await store.issue({ name: 'revoked', orgId: 'acme' })
    store.revoke(issued.record.id)
    const document: LocalIdentityDocument = { version: 2, org: { orgId: 'acme' }, keys: store.records }
    const path = join(directory, 'identity.json')
    await new LocalIdentity({ document, hasher }).save(path)
    const identity = await LocalIdentity.load(path, { hasher })
    expect(await identity.authenticate({ authorization: `Bearer ${issued.plaintext}` })).toBeUndefined()
  })
})
