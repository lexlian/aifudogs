// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AuditChain,
  Ed25519Signer,
  buildEvidencePack,
  generateEd25519KeyPair,
  publishCheckpoint,
  writeEvidencePack,
} from '@aifudogs/gateway-audit'
import type { AuditRecord } from '@aifudogs/gateway-audit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../packages/cli/src/args.ts'
import {
  INDEPENDENT_VERIFIER,
  SELF_CHECK_LABEL,
} from '../../packages/cli/src/audit-verify.ts'
import { main } from '../../packages/cli/src/main.ts'

/**
 * `audit` is a first-class CLI command (help, args union, JSON
 * schema gate), and `audit verify` is a labelled self-check wrapper that
 * spawns the standalone verifier over a REAL signed pack. No verification
 * logic is duplicated here: the verdict comes from the child process.
 */

const ALICE = generateEd25519KeyPair()
const NOW = new Date('2026-11-19T12:00:00.000Z')
const CHAIN_ID = 'chain-1'
const LEDGER_ID = 'dp-1'
const KID = 'audit-1'
const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: KID })

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Run the real CLI in-process, capturing stdout/stderr and the exit code. */
async function runCli(args: readonly string[]): Promise<RunResult> {
  const logs: string[] = []
  const errors: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    logs.push(parts.map(part => String(part)).join(' '))
  })
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    errors.push(parts.map(part => String(part)).join(' '))
  })
  try {
    await main([...args])
    return { code: process.exitCode ?? 0, stdout: logs.join('\n'), stderr: errors.join('\n') }
  } finally {
    process.exitCode = 0
    log.mockRestore()
    error.mockRestore()
  }
}

interface FixtureOptions {
  /** Export only the first N records, leaving a truncated tail. */
  readonly include?: number
  /** Mutate records before packing (to break the hash chain). */
  readonly mutateRecords?: (records: readonly AuditRecord[]) => readonly AuditRecord[]
}

/** Build a real signed pack: hashed records, one signed anchor, one witness. */
async function fixture(options: FixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'afd-audit-verify-cli-'))
  directories.push(root)
  const packDir = join(root, 'pack')

  const chain = new AuditChain({ clock: () => NOW })
  for (let index = 1; index <= 4; index++) {
    chain.append({
      type: 'request.completed',
      actor: `user-${index}`,
      action: 'chat.complete',
      requestId: `req-${index}`,
      at: new Date(Date.UTC(2026, 10, 19, 0, 0, index)).toISOString(),
    })
  }
  const records = [...chain.records()]
  const exported = (options.mutateRecords?.(records) ?? records).slice(0, options.include ?? records.length)
  const head = { seq: records.length, hash: records[records.length - 1]!.hash }
  const checkpoint = publishCheckpoint({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, head, at: NOW, signer })
  const files = {
    'records.ndjson': `${exported.map(record => JSON.stringify(record)).join('\n')}\n`,
    'checkpoints.jsonl': `${JSON.stringify(checkpoint)}\n`,
    'witness.jsonl': `${JSON.stringify(checkpoint)}\n`,
    'keys.json': `${JSON.stringify({ keys: [{ kid: KID, publicKey: ALICE.publicKeyPem }] })}\n`,
  }
  await writeEvidencePack(
    packDir,
    buildEvidencePack({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, files, signer, now: NOW }),
  )
  return { packDir }
}

/** Parse the indented JSON object a `--json` command prints. */
function jsonOf(result: RunResult): Record<string, unknown> {
  return JSON.parse(result.stdout) as Record<string, unknown>
}

describe('audit is a registered CLI command', () => {
  it('parses all three audit subcommands into the typed union', () => {
    expect(parseArgs(['audit', 'export-pack', '--out', 'pack', '--json'])).toMatchObject({
      kind: 'audit', sub: 'export-pack', out: 'pack', json: true,
    })
    expect(parseArgs(['audit', 'verify', 'PACK', '--json'])).toMatchObject({
      kind: 'audit', sub: 'verify', path: 'PACK', json: true,
    })
    expect(parseArgs(['audit', 'status', '--json'])).toMatchObject({
      kind: 'audit', sub: 'status', json: true,
    })
    expect(() => parseArgs(['audit', 'bogus'])).toThrow(/expected "export-pack"/)
  })

  it('lists audit and its subcommands in --help', async () => {
    const result = await runCli(['--help'])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('aifudogs audit  export-pack')
    expect(result.stdout).toContain('aifudogs audit  verify')
    expect(result.stdout).toContain('aifudogs audit  status')
    expect(result.stdout).toContain('self-check, not independent evidence')
  })

  it('emits a stable JSON error for a missing --out / missing pack path', async () => {
    const exported = await runCli(['audit', 'export-pack', '--json'])
    expect(exported.code).toBe(1)
    expect(jsonOf(exported)).toMatchObject({ ok: false, error: { stage: 'audit-export' } })

    const verify = await runCli(['audit', 'verify', '--json'])
    expect(verify.code).toBe(1)
    expect(jsonOf(verify)).toMatchObject({ ok: false, error: { stage: 'audit-verify' } })
  })
})

describe('audit verify is a labelled self-check over the standalone verdict', () => {
  it('passes through the two verdicts on a clean pack, labelled in JSON', async () => {
    const { packDir } = await fixture()
    const result = await runCli(['audit', 'verify', packDir, '--json'])

    expect(result.code, result.stderr).toBe(0)
    expect(jsonOf(result)).toMatchObject({
      ok: true,
      valid: true,
      integrity: 'verified',
      truncation: 'none',
      label: SELF_CHECK_LABEL,
      independentVerifier: INDEPENDENT_VERIFIER,
    })
  })

  it('labels the human output and names the independent artifact', async () => {
    const { packDir } = await fixture()
    const result = await runCli(['audit', 'verify', packDir])

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(SELF_CHECK_LABEL)
    expect(result.stdout).toContain('integrity verified, truncation none')
    expect(result.stdout).toContain(INDEPENDENT_VERIFIER)
  })

  it('exits non-zero on detected tail truncation', async () => {
    const { packDir } = await fixture({ include: 3 })
    const result = await runCli(['audit', 'verify', packDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)).toMatchObject({
      ok: false,
      valid: false,
      integrity: 'verified',
      truncation: 'detected',
      label: SELF_CHECK_LABEL,
    })
  })

  it('exits non-zero on a broken record hash chain', async () => {
    const { packDir } = await fixture({
      mutateRecords: records => records.map((record, index) =>
        index === 1 ? { ...record, hash: 'f'.repeat(64) } : record),
    })
    const result = await runCli(['audit', 'verify', packDir, '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)).toMatchObject({
      ok: false,
      valid: false,
      integrity: 'broken',
      label: SELF_CHECK_LABEL,
    })
  })

  it('audit status refuses with a named diagnostic instead of inventing counters', async () => {
    // `audit status` reads the running data plane's own counters. With no
    // listener it must refuse and name the address, never fabricate zeros.
    const result = await runCli(['audit', 'status', '--json'])

    expect(result.code).toBe(1)
    expect(jsonOf(result)).toMatchObject({
      ok: false,
      error: { stage: 'audit-status' },
    })
    const error = (jsonOf(result).error ?? {}) as Record<string, unknown>
    expect(String(error.cause)).toContain('unreachable')
    expect(String(error.expected)).toContain('/admin/api/status')
  })
})
