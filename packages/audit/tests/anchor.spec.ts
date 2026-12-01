// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import {
  AuditChain,
  AuditCheckpointError,
  FileHighWaterMark,
  JsonlAnchorStore,
  publishCheckpoint,
  verifyCheckpointLog,
} from '@aifudogs/gateway-audit'
import type { AuditCheckpoint } from '@aifudogs/gateway-audit'
import { START, event, fixedClock } from './helpers.ts'

/** D58: the anchor log and the verifier's high-water mark. */

function chainOf(...actions: string[]): AuditChain {
  const chain = new AuditChain({ clock: fixedClock() })
  for (const action of actions) chain.append(event({ action }))
  return chain
}

function checkpointAt(chain: AuditChain, seq: number, prev?: AuditCheckpoint): AuditCheckpoint {
  return publishCheckpoint({
    chainId: 'ledger-a',
    ledgerId: 'dp-1',
    head: { seq, hash: chain.records()[seq - 1]!.hash },
    at: new Date(START),
    ...(prev === undefined ? {} : { prev: { seq: prev.seq, hash: prev.hash } }),
  })
}

/** A fresh temporary directory per test. */
async function temporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'aifudogs-anchor-'))
}

describe('the append-only anchor store (D58)', () => {
  it('appends canonical lines and reads them back in order', async () => {
    const path = join(await temporaryDirectory(), 'checkpoints.ndjson')
    const store = new JsonlAnchorStore(path)
    const chain = chainOf('one', 'two', 'three')
    const first = checkpointAt(chain, 1)
    const second = checkpointAt(chain, 2, first)

    await store.append(first)
    await store.append(second)

    expect(await store.read('ledger-a')).toEqual([first, second])
    expect(await store.latest('ledger-a')).toEqual(second)
    const lines = (await readFile(path, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[0]!)).toEqual(first)
  })

  it('returns nothing for an empty or unknown chain', async () => {
    const store = new JsonlAnchorStore(join(await temporaryDirectory(), 'missing.ndjson'))
    expect(await store.read('ledger-a')).toEqual([])
    expect(await store.latest('ledger-a')).toBeUndefined()
  })

  it('keeps chains apart', async () => {
    const store = new JsonlAnchorStore(join(await temporaryDirectory(), 'checkpoints.ndjson'))
    const chain = chainOf('one')
    const a = checkpointAt(chain, 1)
    const b = publishCheckpoint({ chainId: 'ledger-b', ledgerId: 'dp-2', head: chain.head()!, at: new Date(START) })

    await store.append(a)
    await store.append(b)

    expect(await store.latest('ledger-a')).toEqual(a)
    expect(await store.latest('ledger-b')).toEqual(b)
  })

  it('refuses a hand-edited anchor instead of comparing it quietly', async () => {
    const path = join(await temporaryDirectory(), 'checkpoints.ndjson')
    const store = new JsonlAnchorStore(path)
    const chain = chainOf('one')
    await store.append(checkpointAt(chain, 1))

    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace('"seq":1', '"seq":"1"'))

    await expect(store.read('ledger-a')).rejects.toThrow(AuditCheckpointError)
  })

  it('feeds the anchor-log verifier', async () => {
    const store = new JsonlAnchorStore(join(await temporaryDirectory(), 'checkpoints.ndjson'))
    const chain = chainOf('one', 'two')
    const first = checkpointAt(chain, 1)
    const second = checkpointAt(chain, 2, first)
    await store.append(first)
    await store.append(second)

    expect(verifyCheckpointLog(await store.read('ledger-a')).valid).toBe(true)
  })
})

describe('the high-water mark (D58)', () => {
  it('advances, then reports the same head as unchanged', async () => {
    const mark = new FileHighWaterMark(join(await temporaryDirectory(), 'hwm.json'))
    const head = { seq: 4, hash: 'a'.repeat(64) }

    expect(await mark.observe('ledger-a', head)).toBe('advanced')
    expect(await mark.read('ledger-a')).toEqual(head)
    expect(await mark.observe('ledger-a', head)).toBe('unchanged')
  })

  it('detects a rollback and keeps the higher mark', async () => {
    const mark = new FileHighWaterMark(join(await temporaryDirectory(), 'hwm.json'))
    const high = { seq: 4, hash: 'a'.repeat(64) }
    const low = { seq: 2, hash: 'b'.repeat(64) }
    await mark.observe('ledger-a', high)

    expect(await mark.observe('ledger-a', low)).toBe('rollback')
    expect(await mark.read('ledger-a')).toEqual(high)
  })

  it('detects a fork — the same sequence with a different hash', async () => {
    const mark = new FileHighWaterMark(join(await temporaryDirectory(), 'hwm.json'))
    await mark.observe('ledger-a', { seq: 4, hash: 'a'.repeat(64) })

    expect(await mark.observe('ledger-a', { seq: 4, hash: 'c'.repeat(64) })).toBe('fork')
    expect(await mark.read('ledger-a')).toEqual({ seq: 4, hash: 'a'.repeat(64) })
  })

  it('persists across instances and keeps chains apart', async () => {
    const path = join(await temporaryDirectory(), 'hwm.json')
    const first = new FileHighWaterMark(path)
    await first.observe('ledger-a', { seq: 4, hash: 'a'.repeat(64) })
    await first.observe('ledger-b', { seq: 9, hash: 'b'.repeat(64) })

    const second = new FileHighWaterMark(path)
    expect(await second.read('ledger-a')).toEqual({ seq: 4, hash: 'a'.repeat(64) })
    expect(await second.read('ledger-b')).toEqual({ seq: 9, hash: 'b'.repeat(64) })
  })

  it('returns undefined before anything is verified', async () => {
    const mark = new FileHighWaterMark(join(await temporaryDirectory(), 'hwm.json'))
    expect(await mark.read('ledger-a')).toBeUndefined()
  })

  it('refuses a malformed mark file', async () => {
    const path = join(await temporaryDirectory(), 'hwm.json')
    await writeFile(path, '{"ledger-a":{"seq":"4","hash":"nope"}}')
    const mark = new FileHighWaterMark(path)

    await expect(mark.read('ledger-a')).rejects.toThrow()
  })
})
