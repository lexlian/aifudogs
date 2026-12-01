// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * No anonymous mode (D31).
 *
 * The gateway is an enterprise network edge, not a local-trust host. A
 * deployment with no credential family must refuse to start, a plaintext
 * development key must not be servable on a public interface, and a live
 * server must answer 401 on every data-plane route without a credential.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary directory the test removes. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-anon-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** The smallest config that could serve a chat request. */
function configFor(directory: string): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
  }
}

/** Settled ledger rows, tolerating a not-yet-created file. */
async function ledgerRows(directory: string): Promise<number> {
  const text = await readFile(join(directory, 'usage.jsonl'), 'utf8').catch(() => '')
  return text.trim() === '' ? 0 : text.trim().split('\n').length
}

describe('the gateway has no anonymous mode (D31)', () => {
  it('refuses to start with no credential family', async () => {
    const directory = await workspace()
    await expect(startGateway({
      config: configFor(directory),
      configPath: join(directory, 'gateway.config.json'),
    })).rejects.toMatchObject({
      diagnostic: { stage: 'identity' },
    })
  })

  it('refuses a plaintext development key on a public interface', async () => {
    const directory = await workspace()
    await expect(startGateway({
      config: {
        ...configFor(directory),
        host: '0.0.0.0',
        apiKeys: [{ key: 'sk-gw-dev', tenant: 'dev' }],
      },
      configPath: join(directory, 'gateway.config.json'),
    })).rejects.toMatchObject({
      diagnostic: { stage: 'identity' },
    })
  })

  it('answers 401 on every data-plane route until a key is presented', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: {
        ...configFor(directory),
        apiKeys: [entitledApiKey({ key: 'sk-gw-anon-test', tenant: 'dev', principalId: 'developer', })],
      },
      configPath: join(directory, 'gateway.config.json'),
    })
    cleanup.push(() => gateway.dispose())

    const rowsBefore = await ledgerRows(directory)
    const body = JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'hi' }] })
    const chat = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(chat.status).toBe(401)
    // The refusal is a bare error: it does not echo the credential or echo the
    // (unparsed) body, and it admits no dispatch — nothing reached the ledger.
    expect(await chat.json()).toMatchObject({ error: { code: 'unauthorized' } })
    expect((await fetch(`${gateway.base}/v1/models`)).status).toBe(401)
    expect(await ledgerRows(directory)).toBe(rowsBefore)

    const authorised = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-anon-test' },
      body,
    })
    expect(authorised.status).toBe(200)
  })

  it('refuses malformed credentials and a wrong method before it looks at the body', async () => {
    const directory = await workspace()
    const gateway = await startGateway({
      config: {
        ...configFor(directory),
        apiKeys: [entitledApiKey({ key: 'sk-gw-edge-test', tenant: 'dev', principalId: 'developer' })],
      },
      configPath: join(directory, 'gateway.config.json'),
    })
    cleanup.push(() => gateway.dispose())

    const cases: HeadersInit[] = [
      { authorization: 'Bearer' },
      { authorization: 'Bearer ' },
      { authorization: 'Basic dXNlcjpwYXNz' },
      { 'x-api-key': '' },
      [['authorization', 'Bearer first'], ['authorization', 'Bearer second']],
    ]
    for (const headers of cases) {
      const response = await fetch(`${gateway.base}/v1/models`, { headers })
      expect(response.status, JSON.stringify(headers)).toBe(401)
      expect((await response.json() as { error: { code: string } }).error.code).toBe('unauthorized')
    }

    // Method is decided before the credential: a GET on a POST route is a 405
    // with `Allow`, never a 401 that would hide the routing contract.
    const wrongMethod = await fetch(`${gateway.base}/v1/chat/completions`)
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get('allow')).toBe('POST')

    // A malformed body from an unauthenticated caller is a 401, not a 400: the
    // gateway never parses what it will not admit.
    const malformed = await fetch(`${gateway.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ not json',
    })
    expect(malformed.status).toBe(401)
  })
})
