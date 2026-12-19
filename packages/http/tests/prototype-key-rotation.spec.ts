// SPDX-License-Identifier: Apache-2.0
/**
 * Regression: a zero-length rotation overlap means immediate cutover. The
 * retired-hash check used `elapsed <= overlapMs`, so a request that landed in
 * the same millisecond as the rotation accepted the old secret. Injecting the
 * clock makes the boundary deterministic instead of racing wall time.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

type StoredKey = { id: string; secret: string }

type KeyStoreInstance = {
  load(): Promise<void>
  create(input: { name: string; role: string }): Promise<StoredKey>
  rotate(id: string, input: { overlapMs?: number }): Promise<StoredKey>
  resolve(secret: string): Promise<{ id: string } | null>
}

const { KeyStore } = (await import('../src/server.mjs')) as {
  KeyStore: new (file: string, options?: { now?: () => number }) => KeyStoreInstance
}

const dirs: string[] = []

async function freshDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'aifudogs-keys-'))
  dirs.push(dir)
  return dir
}

function storeAt(file: string, now: () => number): KeyStoreInstance {
  return new KeyStore(file, { now })
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('the prototype virtual-key rotation overlap', () => {
  it('rejects the retired secret immediately when overlapMs is 0, even at the same instant', async () => {
    let clock = Date.parse('2026-12-19T00:00:00.000Z')
    const store = storeAt(join(await freshDir(), 'keys.json'), () => clock)
    const issued = await store.create({ name: 'ci', role: 'admin' })
    const rotated = await store.rotate(issued.id, { overlapMs: 0 })

    // Rotate and resolve share one frozen millisecond: the old check accepted
    // elapsed === 0, which is the flaky nightly failure this pins down.
    expect(await store.resolve(issued.secret)).toBeNull()
    expect(await store.resolve(rotated.secret)).toMatchObject({ id: issued.id })
  })

  it('keeps the retired secret only until the overlap window ends and persists that rule', async () => {
    let clock = Date.parse('2026-12-19T00:00:00.000Z')
    const file = join(await freshDir(), 'keys.json')
    const store = storeAt(file, () => clock)
    const issued = await store.create({ name: 'ci', role: 'admin' })
    const rotated = await store.rotate(issued.id, { overlapMs: 60_000 })

    expect(await store.resolve(issued.secret)).toMatchObject({ id: issued.id })
    clock += 59_999
    expect(await store.resolve(issued.secret)).toMatchObject({ id: issued.id })

    clock += 1
    expect(await store.resolve(issued.secret)).toBeNull()
    expect(await store.resolve(rotated.secret)).toMatchObject({ id: issued.id })

    // A fresh process reading the same file reaches the same decision.
    const reloaded = storeAt(file, () => clock)
    await reloaded.load()
    expect(await reloaded.resolve(issued.secret)).toBeNull()
    expect(await reloaded.resolve(rotated.secret)).toMatchObject({ id: issued.id })
  })
})
