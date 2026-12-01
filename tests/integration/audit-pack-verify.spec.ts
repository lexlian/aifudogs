// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Ed25519Signer,
  buildEvidencePack,
  generateEd25519KeyPair,
  writeEvidencePack,
} from '@aifudogs/gateway-audit'

/**
 * The dependency-light CLI answers one question — has this exported
 * pack been edited since it was signed? Tests build a REAL signed pack
 * on disk (so the producer and the Node-only verifier agree on the wire
 * format), then spawn the verifier as a child process and prove it fails
 * closed on every kind of edit. The CLI itself imports no gateway package.
 */

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../../scripts/verify-audit-pack.mjs', import.meta.url))
const ALICE = generateEd25519KeyPair()
const BOB = generateEd25519KeyPair()
const NOW = new Date('2026-11-19T12:00:00.000Z')

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Spawn `node scripts/verify-audit-pack.mjs …`; capture both streams. */
async function verify(args: readonly string[]): Promise<RunResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], { timeout: 30_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

/** Build a clean signed pack in a fresh temp dir; keys live OUTSIDE the pack. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'afd-verify-pack-'))
  directories.push(root)
  const packDir = join(root, 'pack')
  const keyPath = join(root, 'alice.pub.pem')
  const wrongKeyPath = join(root, 'bob.pub.pem')
  await Promise.all([
    writeFile(keyPath, ALICE.publicKeyPem, 'utf8'),
    writeFile(wrongKeyPath, BOB.publicKeyPem, 'utf8'),
  ])
  const pack = buildEvidencePack({
    chainId: 'chain-1',
    ledgerId: 'dp-1',
    now: NOW,
    signer: new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: 'audit-1' }),
    files: {
      'records.ndjson': '{"seq":1,"model":"m"}\n{"seq":2,"model":"m"}\n',
      'checkpoints.jsonl': '{"seq":2,"hash":"abc"}\n',
      'witness.jsonl': '{"receipt":"witness-1"}\n',
      'keys.json': '{"kids":["audit-1"]}\n',
    },
  })
  await writeEvidencePack(packDir, pack)
  return { root, packDir, keyPath, wrongKeyPath }
}

/** Read, mutate and re-write manifest.json in a fixture pack. */
async function editManifest(packDir: string, edit: (manifest: Record<string, unknown>) => void) {
  const path = join(packDir, 'manifest.json')
  const manifest = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
  edit(manifest)
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
}

const output = (result: RunResult): string => `${result.stdout}\n${result.stderr}`

describe('dependency-light pack-integrity CLI', () => {
  it('exits 0 with a compact summary and matching --json on a clean pack', async () => {
    const { packDir, keyPath } = await fixture()

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).toBe(0)
    expect(output(result)).toContain('verified:')
    expect(output(result)).toContain('4 members')
    expect(output(result)).toContain('chain-1')
    expect(output(result)).toContain('audit-1')

    const machine = await verify([packDir, '--key', keyPath, '--json'])
    expect(machine.code).toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      ok: true,
      chainId: 'chain-1',
      ledgerId: 'dp-1',
      kid: 'audit-1',
      members: 4,
    })
  })

  it('detects a single-byte member edit and names it with expected/actual hash', async () => {
    const { packDir, keyPath } = await fixture()
    const path = join(packDir, 'records.ndjson')
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace('"seq":1', '"seq":9'), 'utf8') // same byte length

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('records.ndjson')
    expect(output(result)).toMatch(/expected [0-9a-f]{64}, got [0-9a-f]{64}/)

    const machine = await verify([packDir, '--key', keyPath, '--json'])
    expect(machine.code).not.toBe(0)
    expect(JSON.parse(machine.stdout)).toMatchObject({
      ok: false,
      reason: 'MEMBER_HASH_MISMATCH',
      member: 'records.ndjson',
    })
  })

  it('detects a removed member', async () => {
    const { packDir, keyPath } = await fixture()
    await unlink(join(packDir, 'keys.json'))

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('keys.json')
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('MEMBER_MISSING')
  })

  it('detects an added member', async () => {
    const { packDir, keyPath } = await fixture()
    await writeFile(join(packDir, 'surprise.json'), '{}', 'utf8')

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('surprise.json')
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('MEMBER_ADDED')
  })

  it('detects a tampered signature', async () => {
    const { packDir, keyPath } = await fixture()
    await editManifest(packDir, (manifest) => {
      const signature = manifest.signature as string
      manifest.signature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
    })

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('signature')
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('BAD_SIGNATURE')
  })

  it('detects an unsigned manifest', async () => {
    const { packDir, keyPath } = await fixture()
    await editManifest(packDir, (manifest) => {
      delete manifest.signature
    })

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('unsigned')
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('UNSIGNED_MANIFEST')
  })

  it('detects a changed manifest member path (signature covers member paths)', async () => {
    const { packDir, keyPath } = await fixture()
    await editManifest(packDir, (manifest) => {
      manifest.members = (manifest.members as Array<Record<string, unknown>>).map((member) =>
        member.path === 'records.ndjson' ? { ...member, path: 'renamed.ndjson' } : member,
      )
    })

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('BAD_SIGNATURE')
  })

  it('refuses an unknown manifest version', async () => {
    const { packDir, keyPath } = await fixture()
    await editManifest(packDir, (manifest) => {
      manifest.version = 2
    })

    const result = await verify([packDir, '--key', keyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('version')
    expect(JSON.parse((await verify([packDir, '--key', keyPath, '--json'])).stdout).reason).toBe('UNSUPPORTED_VERSION')
  })

  it('refuses the wrong key', async () => {
    const { packDir, wrongKeyPath } = await fixture()

    const result = await verify([packDir, '--key', wrongKeyPath])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('signature')
    expect(JSON.parse((await verify([packDir, '--key', wrongKeyPath, '--json'])).stdout).reason).toBe('BAD_SIGNATURE')
  })

  it('refuses a missing key file', async () => {
    const { packDir, root } = await fixture()

    const result = await verify([packDir, '--key', join(root, 'no-such-key.pem')])
    expect(result.code).not.toBe(0)
    expect(output(result)).toContain('key')
    expect(JSON.parse((await verify([packDir, '--key', join(root, 'no-such-key.pem'), '--json'])).stdout).reason).toBe(
      'UNREADABLE_KEY',
    )
  })

  it('prints usage and exits 0 on --help', async () => {
    const result = await verify(['--help'])
    expect(result.code).toBe(0)
    expect(output(result)).toContain('aifudogs-verify-pack')
    expect(output(result)).toContain('--key')
  })
})
