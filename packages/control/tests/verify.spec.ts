// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditChain,
  JsonlAnchorStore,
  publishCheckpoint,
  toNdjson,
} from '@aifudogs/gateway-audit'
import type { AnchorStore, AuditCheckpoint, AuditEvent } from '@aifudogs/gateway-audit'
import { FileAuditChainSource, verifyAuditChain } from '../src/verify.ts'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

/** A temp dir per test. */
async function workspace(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'afd-verify-'))
  directories.push(directory)
  return directory
}

/** An event that survives both modes. */
function event(index: number): AuditEvent {
  return {
    type: 'request.completed',
    actor: `u.${index}`,
    action: 'chat.complete',
    target: `req_${index}`,
    requestId: `req_${index}`,
    at: new Date(Date.UTC(2026, 10, 12, 0, 0, index)).toISOString(),
  }
}

/** A chain of `count` records, written to disk. */
async function ledger(directory: string, count: number): Promise<{ path: string; chain: AuditChain }> {
  const chain = new AuditChain({ clock: () => new Date(Date.UTC(2026, 10, 12, 0, 0, 0)) })
  for (let index = 1; index <= count; index++) chain.append(event(index))
  const path = join(directory, 'audit.ndjson')
  await writeFile(path, toNdjson(chain.records()))
  return { path, chain }
}

/** A local-only source: the anchor log is the producer-adjacent copy. */
function source(chainId: string, ledgerPath: string, anchorPath: string): FileAuditChainSource {
  return new FileAuditChainSource({ chainId, ledger: ledgerPath, anchors: anchorPath })
}

/** A source reading its anchor from an independent witness copy. */
function witnessedSource(
  chainId: string,
  ledgerPath: string,
  anchorPath: string,
  copy: JsonlAnchorStore,
  ledgerId?: string,
): FileAuditChainSource {
  return new FileAuditChainSource({
    chainId,
    ...(ledgerId === undefined ? {} : { ledgerId }),
    ledger: ledgerPath,
    anchors: anchorPath,
    checkpointStore: copy,
  })
}

/**
 * Publish checkpoints to both the primary log and an independent witness copy.
 * Only a witnessed anchor can be green (owner decision D7); the local-only
 * `source()` above stays diagnostic.
 */
async function publishBoth(
  anchorPath: string,
  witnessPath: string,
  checkpoints: readonly AuditCheckpoint[],
): Promise<JsonlAnchorStore> {
  const primary = new JsonlAnchorStore(anchorPath)
  const copy = new JsonlAnchorStore(witnessPath)
  for (const checkpoint of checkpoints) {
    await primary.append(checkpoint)
    await copy.append(checkpoint)
  }
  return copy
}

/** Publish to both logs and return a witness-backed source over `ledgerPath`. */
async function witnessed(
  chainId: string,
  ledgerPath: string,
  anchorPath: string,
  witnessPath: string,
  checkpoints: readonly AuditCheckpoint[],
  ledgerId?: string,
): Promise<FileAuditChainSource> {
  const copy = await publishBoth(anchorPath, witnessPath, checkpoints)
  return witnessedSource(chainId, ledgerPath, anchorPath, copy, ledgerId)
}

describe('audit verification', () => {
  it('keeps an unanchored chain honest: integrity verified, truncation unknown, not valid', async () => {
    const directory = await workspace()
    const { path: ledgerPath } = await ledger(directory, 3)
    const result = await verifyAuditChain(source('inference', ledgerPath, join(directory, 'anchors.ndjson')))

    // The two verdicts stay separate: an intact walk is not a green pass when
    // there is no anchor to rule out a lost tail.
    expect(result.integrity).toBe('verified')
    expect(result.truncation).toBe('unknown')
    expect(result.valid).toBe(false)
    expect(result.checked).toBe(3)
    expect(result.head?.seq).toBe(3)
    expect(result.checkpoint).toBeNull()
    expect(result.warning).toContain('tail truncation cannot be detected')
  })

  it('anchors the verdict on a published, witnessed checkpoint', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 4)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })

    const result = await verifyAuditChain(
      await witnessed('inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [checkpoint]),
      { now: new Date(Date.UTC(2026, 10, 12, 0, 2, 0)) },
    )
    // The only green path: integrity verified AND truncation 'none' against a
    // witness copy.
    expect(result.valid).toBe(true)
    expect(result.truncation).toBe('none')
    expect(result.checkpoint).toEqual({
      seq: 4,
      at: '2026-11-12T00:01:00.000Z',
      anchor: 'checkpoint',
      signatureVerified: false,
    })
    expect(result.checkpointAgeSec).toBe(60)
    expect(result.warning).toContain('unauthenticated')
  })

  it('detects a truncated tail through the anchor', async () => {
    const directory = await workspace()
    const { chain } = await ledger(directory, 5)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })
    const copy = await publishBoth(
      join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [checkpoint],
    )

    // Drop the newest two records: the remaining chain is internally perfect.
    const { path: truncated } = await ledger(directory, 3)
    const result = await verifyAuditChain(
      witnessedSource('inference', truncated, join(directory, 'anchors.ndjson'), copy),
    )
    expect(result.valid).toBe(false)
    expect(result.integrity).toBe('verified')
    expect(result.truncation).toBe('detected')
    expect(result.reason).toBe('tail-truncated')
    expect(result.brokenAt).toBe(4)
    expect(result.checked).toBe(3)
    expect(result.warning).toContain('the tail is missing')
    expect(result.head?.seq).toBe(3)
  })

  it('reports a broken link as an integrity failure', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 3)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })

    const text = await readFile(ledgerPath, 'utf8')
    const lines = text.trim().split('\n')
    const middle = JSON.parse(lines[1]!) as { event: { requestId: string } }
    middle.event.requestId = 'req_tampered'
    lines[1] = JSON.stringify(middle)
    await writeFile(ledgerPath, `${lines.join('\n')}\n`)

    const result = await verifyAuditChain(
      await witnessed(
        'inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [checkpoint],
      ),
    )
    expect(result.valid).toBe(false)
    expect(result.integrity).toBe('broken')
    expect(result.reason).toBe('record-hash')
    expect(result.brokenAt).toBe(2)
  })

  it('refuses a checkpoint whose signature does not verify', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 2)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
      signer: { alg: 'Ed25519', kid: 'k1', sign: () => 'c2ln' },
    })
    const witness = new JsonlAnchorStore(join(directory, 'witness.ndjson'))
    await witness.append(checkpoint)

    const result = await verifyAuditChain(new FileAuditChainSource({
      chainId: 'inference',
      ledger: ledgerPath,
      anchors: join(directory, 'anchors.ndjson'),
      checkpointStore: witness,
      verifier: { verify: () => false },
    }))
    expect(result.valid).toBe(false)
    expect(result.integrity).toBe('unknown')
    expect(result.reason).toBe('checkpoint-signature')
    expect(result.checkpoint?.signatureVerified).toBe(false)
  })

  // D1 — a signed checkpoint with no verifier is a named refusal, matching the
  // canonical verifier which throws instead of reporting a green anchor.
  it('refuses a signed checkpoint when no verifier is configured', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 2)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
      signer: { alg: 'Ed25519', kid: 'k1', sign: () => 'c2ln' },
    })
    const witness = await witnessed(
      'inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [checkpoint],
    )
    const result = await verifyAuditChain(witness)
    expect(result).toMatchObject({
      valid: false,
      integrity: 'unknown',
      truncation: 'unknown',
      reason: 'checkpoint-no-verifier',
    })
    expect(result.warning).toContain('no verifier is configured')
  })

  // D3 — a request-pinned head is diagnostic only: it is reported, but never
  // produces truncation:none / valid:true.
  it('demotes a request-pinned head to a diagnostic, never a valid anchor', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 3)
    const result = await verifyAuditChain(source('inference', ledgerPath, join(directory, 'anchors.ndjson')), {
      expectedHead: chain.head()!,
    })
    expect(result).toMatchObject({
      valid: false,
      integrity: 'verified',
      truncation: 'unknown',
      reason: 'unauthenticated-anchor',
    })
    expect(result.checkpoint).toMatchObject({ anchor: 'request', signatureVerified: false })
    expect(result.warning).toContain('diagnostic only')
  })

  // D4 — an anchor naming another chain or ledger is refused.
  it('refuses a checkpoint naming a different chain', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 3)
    const checkpoint = publishCheckpoint({
      chainId: 'another-chain',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })
    // A witness that still serves the foreign checkpoint: a chain-filtering
    // store would hide it, so inject it directly.
    const copy: AnchorStore = {
      append: async () => {},
      read: async () => [checkpoint],
      latest: async () => checkpoint,
    }
    const result = await verifyAuditChain(new FileAuditChainSource({
      chainId: 'inference',
      ledger: ledgerPath,
      anchors: join(directory, 'anchors.ndjson'),
      checkpointStore: copy,
    }))
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-identity' })
    expect(result.warning).toContain('does not belong to this chain')
  })

  it('refuses a checkpoint naming a different ledger', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 3)
    const checkpoint = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'someone-else',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })
    const result = await verifyAuditChain(
      await witnessed(
        'inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [checkpoint], 'ledger-1',
      ),
    )
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-identity' })
    expect(result.warning).toContain('ledgerId someone-else != ledger-1')
  })

  // D5 — the whole `prev` spine is verified before an anchor is trusted.
  it('refuses a checkpoint log with a broken prev linkage', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 2)
    const first = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: { seq: 1, hash: chain.records()[0]!.hash },
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })
    const second = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 2, 0)),
      prev: { seq: 1, hash: '0'.repeat(64) },
    })
    const result = await verifyAuditChain(
      await witnessed(
        'inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [first, second],
      ),
    )
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-log' })
    expect(result.warning).toContain('checkpoint-prev')
  })

  it('refuses a checkpoint log that rolls back to an older head', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 2)
    const first = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: { seq: 1, hash: chain.records()[0]!.hash },
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    })
    const rollback = publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      // Same sequence as its predecessor: the log went backwards, so
      // verifyCheckpointLog refuses it as a rollback.
      head: { seq: 1, hash: 'b'.repeat(64) },
      at: new Date(Date.UTC(2026, 10, 12, 0, 2, 0)),
    })
    const result = await verifyAuditChain(
      await witnessed(
        'inference', ledgerPath, join(directory, 'anchors.ndjson'), join(directory, 'witness.ndjson'), [first, rollback],
      ),
    )
    expect(result).toMatchObject({ valid: false, reason: 'checkpoint-log' })
    expect(result.warning).toContain('checkpoint-rollback')
  })

  // D7 — a local-only anchor is visible, but never green.
  it('reports a local-only anchor as a diagnostic with no valid verdict', async () => {
    const directory = await workspace()
    const { path: ledgerPath, chain } = await ledger(directory, 3)
    const anchorPath = join(directory, 'anchors.ndjson')
    await new JsonlAnchorStore(anchorPath).append(publishCheckpoint({
      chainId: 'inference',
      ledgerId: 'ledger-1',
      head: chain.head()!,
      at: new Date(Date.UTC(2026, 10, 12, 0, 1, 0)),
    }))

    const result = await verifyAuditChain(source('inference', ledgerPath, anchorPath))
    expect(result).toMatchObject({
      valid: false,
      integrity: 'verified',
      truncation: 'unknown',
      reason: 'no-witness',
    })
    expect(result.checkpoint).toMatchObject({ anchor: 'checkpoint', seq: 3 })
    expect(result.warning).toContain('local-only')
  })
})
