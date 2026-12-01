// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { initI18n } from '@aifudogs/gateway-i18n'
import { fromNdjson, verifyChain } from '@aifudogs/gateway-audit'
import { startGateway } from '../../packages/cli/src/serve.ts'
import type { CliConfig } from '../../packages/cli/src/config.ts'
import { entitledApiKey, writeIntegrationRegistry } from './helpers/entitlement.ts'

/**
 * The audit chain, end to end (wiring).
 *
 * A live gateway writes one chained record per request, the record joins to a
 * metadata-only window by hash in either mode, and a restart resumes the chain
 * rather than renumbering it.
 */

const cleanup: Array<() => Promise<void>> = []

beforeAll(async () => {
  await initI18n('en')
})

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

/** A temporary workspace the test removes, with the fixture registry beside the config. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  await writeIntegrationRegistry(directory, ['mock-chat'])
  return directory
}

/** A config over the workspace, with the given audit mode. */
function configFor(directory: string, mode: 'metadata_only' | 'full_payload'): CliConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: directory,
    ledger: join(directory, 'usage.jsonl'),
    // D9: `full_payload` keeps ~2 MiB records in `AuditChain.entries`, so it
    // requires the parity profile until that memory is bounded.
    audit: { mode, ...(mode === 'full_payload' ? { durability: 'sync' as const } : {}) },
    apiKeys: [entitledApiKey({ key: 'sk-gw-audit-test', tenant: 'dev', principalId: 'developer', })],
    models: [{ id: 'mock-chat', capabilities: ['chat'], targets: [{ provider: 'mock' }] }],
  }
}

/** One chat request against a running gateway. */
async function chat(base: string): Promise<void> {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer sk-gw-audit-test' },
    // The provider form keeps this a plain completion: one pair, no failover.
    body: JSON.stringify({ model: 'mock/mock-chat', messages: [{ role: 'user', content: 'the prompt' }] }),
  })
  expect(response.status).toBe(200)
}

/** Read and parse the chain file, waiting for `count` records to land. */
async function chainOf(directory: string, count = 1) {
  // The response is written before the closing phases finish, so the file can
  // lag the client by a moment; poll rather than sleep a fixed interval.
  const deadline = Date.now() + 2_000
  for (;;) {
    try {
      const records = fromNdjson(await readFile(join(directory, 'audit.jsonl'), 'utf8'))
      if (records.length >= count || Date.now() > deadline) return records
    } catch (error) {
      if (Date.now() > deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

describe('the audit chain', () => {
  it('writes a verifiable record and keeps only the hash in metadata_only', async () => {
    const directory = await workspace()
    const gateway = await startGateway({ config: configFor(directory, 'metadata_only'), configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => gateway.dispose())

    await chat(gateway.base)
    await gateway.dispose()
    cleanup.pop()

    const records = await chainOf(directory)
    expect(records).toHaveLength(1)
    expect(verifyChain(records).valid).toBe(true)
    const event = records[0]!.event
    expect(records[0]!.mode).toBe('metadata_only')
    expect(event.input).toBeUndefined()
    expect(event.output).toBeUndefined()
    // The digest is present in both modes, which is what joins them.
    expect(event.metadata?.responseHash).toMatch(/^[0-9a-f]{64}$/)
    // An unpriced deployment settles the request with a reason and no amount,
    // and the canonical audit record carries the reason rather than an
    // explicit `undefined` (decision 2, 2026-11-14). The reason names the served
    // model beside the requested address, so the two can never be confused.
    expect(event.metadata?.costMicros).toBeUndefined()
    expect(event.metadata?.unpricedReason).toMatch(/no rate card prices the served model "mock-chat" \(requested "mock\/mock-chat"/)
  })

  it('retains the text in full_payload', async () => {
    const directory = await workspace()
    const gateway = await startGateway({ config: configFor(directory, 'full_payload'), configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => gateway.dispose())

    await chat(gateway.base)
    await gateway.dispose()
    cleanup.pop()

    const records = await chainOf(directory)
    expect(records[0]!.mode).toBe('full_payload')
    expect(records[0]!.event.input).toContain('the prompt')
    expect(records[0]!.event.output).toContain('aifudogs')
    expect(verifyChain(records).valid).toBe(true)
  })

  it('resumes the chain across a restart instead of renumbering it', async () => {
    const directory = await workspace()
    const config = configFor(directory, 'metadata_only')

    const first = await startGateway({ config, configPath: join(directory, 'gateway.config.json') })
    await chat(first.base)
    await first.dispose()

    const second = await startGateway({ config, configPath: join(directory, 'gateway.config.json') })
    cleanup.push(() => second.dispose())
    await chat(second.base)
    await second.dispose()
    cleanup.pop()

    const records = await chainOf(directory, 2)
    expect(records.map(record => record.seq)).toEqual([1, 2])
    expect(verifyChain(records).valid).toBe(true)
  })
})
