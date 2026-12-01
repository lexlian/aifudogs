// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditChain,
  Ed25519Signer,
  buildEvidencePack,
  generateEd25519KeyPair,
  publishCheckpoint,
  writeEvidencePack,
} from '@aifudogs/gateway-audit'
import type { AuditCheckpoint, AuditRecord, ChainHead } from '@aifudogs/gateway-audit'

/**
 * The standalone verifier recomputes the chain from the published rules.
 * Every fixture here is a REAL signed pack carrying REAL AuditChain
 * records and publishCheckpoint anchors, written to disk; the verifier runs in
 * a separate Node process that imports no gateway package.
 */

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../scripts/verify-audit-chain.mjs', import.meta.url))
const ALICE = generateEd25519KeyPair()
const BOB = generateEd25519KeyPair()
const NOW = new Date('2026-11-19T12:00:00.000Z')
const CHAIN_ID = 'chain-1'
const LEDGER_ID = 'dp-1'
const KID = 'audit-1'

const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: KID })
const bobSigner = new Ed25519Signer({ privateKey: BOB.privateKeyPem, kid: 'bob' })

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Spawn `node scripts/verify-audit-chain.mjs …`; capture both streams. */
async function verify(args: readonly string[]): Promise<RunResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], { timeout: 30_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

interface Verdict {
  readonly valid: boolean
  readonly integrity: string
  readonly truncation: string
  readonly reason?: string
  readonly checked?: number
  readonly records?: number
  readonly head?: ChainHead | null
  readonly anchor?: ChainHead | null
  readonly brokenAt?: number
  readonly witnessMissing?: readonly { readonly seq: number; readonly hash: string }[]
}

/** Run with --json and parse the machine-readable verdict. */
async function verdictOf(packDir: string): Promise<Verdict> {
  const result = await verify([packDir, '--json'])
  return JSON.parse(result.stdout) as Verdict
}

interface FixtureOptions {
  /** How many records the producer actually wrote to the chain. */
  readonly count?: number
  /** How many of those records are exported in the pack (tail truncation). */
  readonly include?: number
  /** The head sequence the checkpoint publishes. */
  readonly anchorSeq?: number
  /** Export no witness copy, so no checkpoint can be an anchor. */
  readonly noWitness?: boolean
  /** Sign the checkpoints with a key absent from keys.json. */
  readonly checkpointSigner?: Ed25519Signer
  /** Replace the records before packing (middle tamper, deletion, reorder). */
  readonly mutateRecords?: (records: readonly AuditRecord[]) => readonly AuditRecord[]
  /** Build a custom checkpoint log (e.g. a broken prev link). */
  readonly checkpoints?: (context: { readonly records: readonly AuditRecord[]; readonly head: ChainHead }) => readonly AuditCheckpoint[]
}

/** Build a clean signed pack and return its directory plus the real head. */
async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'afd-verify-chain-'))
  directories.push(root)
  const packDir = join(root, 'pack')

  const count = options.count ?? 4
  const chain = new AuditChain({ clock: () => NOW })
  for (let index = 1; index <= count; index += 1) {
    chain.append({
      type: 'request.completed',
      actor: `user-${index}`,
      action: 'chat.complete',
      requestId: `req-${index}`,
      at: new Date(Date.UTC(2026, 10, 19, 0, 0, index)).toISOString(),
    })
  }
  const records = [...chain.records()]
  const exported = (options.mutateRecords?.(records) ?? records).slice(0, options.include ?? count)
  const anchorSeq = options.anchorSeq ?? count
  const head = { seq: anchorSeq, hash: records[anchorSeq - 1]!.hash }

  const checkpoints =
    options.checkpoints?.({ records, head }) ??
    [publishCheckpoint({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, head, at: NOW, signer: options.checkpointSigner ?? signer })]
  const files: Record<string, string> = {
    'records.ndjson': exported.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'checkpoints.jsonl': checkpoints.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
    'witness.jsonl': options.noWitness
      ? ''
      : checkpoints.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
    'keys.json': `${JSON.stringify({ keys: [{ kid: KID, publicKey: ALICE.publicKeyPem }] })}\n`,
  }
  await writeEvidencePack(
    packDir,
    buildEvidencePack({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, files, signer, now: NOW }),
  )
  return { packDir, head, records, checkpoints, files }
}

/** Rebuild a pack with edited member text so the manifest stays valid. */
async function repack(packDir: string, files: Record<string, string>) {
  await writeEvidencePack(
    packDir,
    buildEvidencePack({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, files, signer, now: NOW }),
  )
}

/** Change a signed member's bytes directly in manifest.json. */
async function editManifest(packDir: string, edit: (manifest: Record<string, unknown>) => void) {
  const path = join(packDir, 'manifest.json')
  const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  edit(manifest)
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

const output = (result: RunResult): string => `${result.stdout}\n${result.stderr}`

describe('standalone independent chain verifier', () => {
  it('exits 0 on a clean pack with two verdicts, counts and hashes — no payloads', async () => {
    const { packDir, head } = await fixture()

    const result = await verify([packDir])
    expect(result.code).toBe(0)
    expect(output(result)).toContain('integrity verified, truncation none')
    expect(output(result)).toContain(`head: ${head.seq}:${head.hash}`)
    expect(output(result)).toContain(`anchor: ${head.seq}:${head.hash}`)
    expect(output(result)).toContain('records: 4 total, 4 checked')
    // Record payloads (actor/requestId) must never be echoed.
    expect(output(result)).not.toContain('user-1')
    expect(output(result)).not.toContain('req-1')

    const machine = await verify([packDir, '--json'])
    expect(machine.code).toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      valid: true,
      integrity: 'verified',
      truncation: 'none',
      records: 4,
      checked: 4,
      head,
      anchor: { seq: head.seq, hash: head.hash },
    })
  })

  it('detects a mutated middle record as broken integrity', async () => {
    const { packDir, files, records } = await fixture()
    const tampered = records.map((record) =>
      record.seq === 2 ? { ...record, event: { ...record.event, actor: 'user-X' } } : record,
    )
    await repack(packDir, {
      ...files,
      'records.ndjson': tampered.map((record) => JSON.stringify(record)).join('\n') + '\n',
    })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      valid: false,
      integrity: 'broken',
      truncation: 'none',
      reason: 'RECORD_HASH',
      brokenAt: 2,
    })
  })

  it('detects a deleted middle record and a reorder as sequence breaks', async () => {
    const first = await fixture({
      anchorSeq: 3,
      mutateRecords: (records) => records.filter((record) => record.seq !== 2),
    })
    expect(await verdictOf(first.packDir)).toMatchObject({ integrity: 'broken', reason: 'RECORD_SEQUENCE', brokenAt: 3 })

    const second = await fixture({
      mutateRecords: (records) => [records[1]!, records[0]!, ...records.slice(2)],
    })
    expect(await verdictOf(second.packDir)).toMatchObject({ integrity: 'broken', reason: 'RECORD_SEQUENCE', brokenAt: 2 })
  })

  it('reports truncation separately: a witnessed anchor detects a shortened tail', async () => {
    const { packDir } = await fixture({ count: 4, include: 2 })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      valid: false,
      integrity: 'verified',
      truncation: 'detected',
      reason: 'TAIL_TRUNCATED',
      checked: 2,
    })
  })

  it('never green-passes without an anchor: witness missing and no checkpoints', async () => {
    const noWitness = await fixture({ noWitness: true })
    const unwitnessed = await verdictOf(noWitness.packDir)
    expect(unwitnessed.valid).toBe(false)
    expect(unwitnessed.truncation).toBe('unknown')
    expect(unwitnessed.reason).toBe('WITNESS_MISSING')
    expect(unwitnessed.witnessMissing).toHaveLength(1)

    const noAnchor = await fixture({ checkpoints: () => [] })
    const missing = await verdictOf(noAnchor.packDir)
    expect(missing.valid).toBe(false)
    expect(missing.truncation).toBe('unknown')
    expect(missing.reason).toBe('NO_ANCHOR')
  })

  it('refuses a tampered checkpoint signature', async () => {
    const { packDir, files, checkpoints } = await fixture()
    const tampered = checkpoints.map((checkpoint) => ({
      ...checkpoint,
      signature: `${checkpoint.signature![0] === 'A' ? 'B' : 'A'}${checkpoint.signature!.slice(1)}`,
    }))
    await repack(packDir, {
      ...files,
      'checkpoints.jsonl': tampered.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
      'witness.jsonl': tampered.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
    })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      valid: false,
      truncation: 'unknown',
      reason: 'CHECKPOINT_SIGNATURE',
    })
  })

  it('refuses an unknown checkpoint kid', async () => {
    const { packDir } = await fixture({ checkpointSigner: bobSigner })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({ valid: false, reason: 'UNKNOWN_KID' })
    expect((await verify([packDir])).code).not.toBe(0)
  })

  it('refuses a broken checkpoint prev linkage', async () => {
    const { packDir } = await fixture({
      checkpoints: ({ records, head }) => [
        publishCheckpoint({
          chainId: CHAIN_ID,
          ledgerId: LEDGER_ID,
          head: { seq: 3, hash: records[2]!.hash },
          at: NOW,
          signer,
        }),
        publishCheckpoint({
          chainId: CHAIN_ID,
          ledgerId: LEDGER_ID,
          head,
          prev: { seq: 3, hash: 'f'.repeat(64) },
          at: NOW,
          signer,
        }),
      ],
    })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({ valid: false, reason: 'CHECKPOINT_LINK' })
  })

  it('refuses an unknown record mode with a named reason (D6)', async () => {
    const { packDir } = await fixture({
      mutateRecords: records => records.map((record) =>
        record.seq === 2 ? { ...record, mode: 'bogus' as AuditRecord['mode'] } : record,
      ),
    })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    const refusal = JSON.parse(machine.stdout) as Verdict & { message?: string }
    expect(refusal).toMatchObject({ valid: false, integrity: 'unknown', reason: 'MALFORMED_MEMBER' })
    expect(refusal.message).toContain('mode must be metadata_only or full_payload')
    // The human-readable path fails closed too, not just --json.
    expect((await verify([packDir])).code).not.toBe(0)
  })

  it('refuses a manifest edit before reading the chain', async () => {
    const { packDir } = await fixture()
    await editManifest(packDir, (manifest) => {
      const signature = manifest.signature as string
      manifest.signature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
    })

    const machine = await verify([packDir, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({ valid: false, integrity: 'unknown', reason: 'BAD_SIGNATURE' })
  })

  it('prints usage and exits 0 on --help', async () => {
    const result = await verify(['--help'])
    expect(result.code).toBe(0)
    expect(output(result)).toContain('aifudogs-verify-chain')
    expect(output(result)).toContain('--json')
  })
})
