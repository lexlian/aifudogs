// SPDX-License-Identifier: Apache-2.0
/**
 * An L1 purge is a ledger event, not a cache event (D-C5).
 *
 * The record must survive the thing it describes: the cache is what is being
 * destroyed, so the proof lives in `<dataDir>/cache-purge.jsonl` and nothing in
 * the serving path touches it.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryCacheStore } from '@aifudogs/gateway-cache'
import type { CacheEntry } from '@aifudogs/gateway-cache'
import { purgeNamespace } from '../src/cache-purge.ts'

const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-purge-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function entry(key: string, namespace: string): CacheEntry {
  return {
    key,
    namespace,
    storedAt: 0,
    expiresAt: Number.MAX_SAFE_INTEGER,
    bytes: 1,
    model: 'chat',
    provider: 'mock',
    servedModel: 'chat',
    chunks: [{ type: 'finish', reason: 'stop' }],
  }
}

const readLedger = async (path: string): Promise<Array<Record<string, unknown>>> => {
  const text = await readFile(path, 'utf8')
  return text.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('cache purge (D-C5)', () => {
  it('removes the namespace and records one erasure event', async () => {
    const directory = await workspace()
    const store = new MemoryCacheStore({ now: () => 0 })
    await store.set(entry('a', 'acme'))
    await store.set(entry('b', 'acme'))
    await store.set(entry('c', 'globex'))
    const ledgerPath = join(directory, 'cache-purge.jsonl')

    const record = await purgeNamespace({
      store,
      namespace: 'acme',
      actor: 'ops@example.com',
      ledgerPath,
      storeKind: 'memory',
      now: () => new Date('2026-11-13T10:00:00Z'),
    })

    expect(record).toMatchObject({
      type: 'cache.purge',
      namespace: 'acme',
      removed: 2,
      actor: 'ops@example.com',
      store: 'memory',
      at: '2026-11-13T10:00:00.000Z',
    })
    // The other tenant is untouched.
    expect(await store.get('c')).toBeDefined()
    expect(await store.get('a')).toBeUndefined()

    const lines = await readLedger(ledgerPath)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ namespace: 'acme', removed: 2, actor: 'ops@example.com' })
  })

  it('records zero for an empty namespace instead of failing', async () => {
    const directory = await workspace()
    const store = new MemoryCacheStore({ now: () => 0 })
    const ledgerPath = join(directory, 'cache-purge.jsonl')
    const record = await purgeNamespace({
      store,
      namespace: 'nobody',
      actor: 'ops@example.com',
      ledgerPath,
      storeKind: 'memory',
    })
    expect(record.removed).toBe(0)
    expect((await readLedger(ledgerPath))[0]).toMatchObject({ namespace: 'nobody', removed: 0 })
  })

  it('appends to an existing ledger and never rewrites it', async () => {
    const directory = await workspace()
    const ledgerPath = join(directory, 'cache-purge.jsonl')
    // A previous erasure, written by an earlier process.
    await writeFile(ledgerPath, `${JSON.stringify({ type: 'cache.purge', namespace: 'old', removed: 7, actor: 'a', store: 'redis', at: '2026-11-01T00:00:00Z' })}\n`, 'utf8')
    const store = new MemoryCacheStore({ now: () => 0 })
    await store.set(entry('x', 'acme'))
    await purgeNamespace({ store, namespace: 'acme', actor: 'b', ledgerPath, storeKind: 'memory' })
    const lines = await readLedger(ledgerPath)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ namespace: 'old', removed: 7 })
    expect(lines[1]).toMatchObject({ namespace: 'acme', removed: 1 })
  })
})
