// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AuditChain,
  Ed25519Signer,
  JsonlAnchorStore,
  generateEd25519KeyPair,
  publishCheckpoint,
  toNdjson,
} from '@aifudogs/gateway-audit'
import { SqliteDatabase } from '@aifudogs/gateway-control'
import { SqlAuditWitness } from '../../packages/cli/src/control.ts'
import { main } from '../../packages/cli/src/main.ts'
import { sixKeyConfig, writeSixKeyConfig } from './helpers/config.ts'

/**
 * The CLI is the first PRODUCER of the evidence pack. These tests
 * build real durable evidence with the existing audit APIs (a hashed ledger, a
 * signed anchor, a control-plane witness copy), run the producer in-process via
 * the real CLI entry point, and then hand the result to the standalone
 * verifier. The fail-closed branches are proven by refusing before any pack is
 * written, never by emitting a partial artifact.
 */

const run = promisify(execFile)
const verifier = fileURLToPath(new URL('../../scripts/verify-audit-pack.mjs', import.meta.url))
const CHAIN_ID = 'chain-1'
const LEDGER_ID = 'dp-1'
const KID = 'audit-1'
const AT = new Date('2026-11-19T12:00:00.000Z')

const directories: string[] = []

afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

interface RunResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Spawn `node <script> …`, capturing both streams and the exit code. */
async function spawnNode(script: string, args: readonly string[]): Promise<RunResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], { timeout: 30_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

/** A fresh workspace registered for cleanup. */
async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'afd-audit-export-'))
  directories.push(dir)
  return dir
}

/**
 * Build a real ledger, one signed anchor and one witness receipt, plus the
 * deployment config that points at them. Callers may trim the artifacts before
 * exporting to exercise the fail-closed branches.
 */
async function fixture(options: { readonly witness?: boolean } = {}) {
  const dir = await workspace()
  const data = join(dir, 'data')
  await mkdir(data, { recursive: true })

  const keys = generateEd25519KeyPair()
  const privatePath = join(dir, 'private.pem')
  const publicPath = join(dir, 'public.pem')
  await Promise.all([
    writeFile(privatePath, keys.privateKeyPem, 'utf8'),
    writeFile(publicPath, keys.publicKeyPem, 'utf8'),
  ])

  // A real hashed chain: three records, one head, one signed checkpoint.
  const chain = new AuditChain({ clock: () => AT })
  for (let index = 1; index <= 3; index++) {
    chain.append({
      type: 'request.completed',
      actor: `u.${index}`,
      action: 'chat.complete',
      requestId: `req_${index}`,
      at: new Date(Date.UTC(2026, 10, 19, 0, 0, index)).toISOString(),
    })
  }
  const head = chain.head()
  if (head === null) throw new Error('the fixture chain has no head')
  const ledgerPath = join(data, 'audit.jsonl')
  const anchorsPath = join(data, 'audit.anchors.jsonl')
  await writeFile(ledgerPath, toNdjson(chain.records()), 'utf8')

  const checkpoint = publishCheckpoint({
    chainId: CHAIN_ID,
    ledgerId: LEDGER_ID,
    head,
    at: AT,
    signer: new Ed25519Signer({ privateKey: keys.privateKeyPem, kid: KID }),
  })
  await new JsonlAnchorStore(anchorsPath).append(checkpoint)

  // The witness copy lives in the control database, written through the same
  // seam the data plane uses in production.
  const witnessDatabase = join(data, 'control.sqlite')
  if (options.witness !== false) {
    const database = new SqliteDatabase(witnessDatabase)
    try {
      await new SqlAuditWitness(database).append(checkpoint)
    } finally {
      await database.close()
    }
  }

  const configPath = join(dir, 'gateway.config.yaml')
  await writeConfig(configPath, { data, ledgerPath, anchorsPath, privatePath, publicPath, witnessDatabase }, options)
  return { dir, data, configPath, ledgerPath, anchorsPath, privatePath, publicPath, witnessDatabase }
}

/** Write the deployment config; `witness: false` removes the witness section. */
async function writeConfig(
  path: string,
  paths: {
    readonly data: string
    readonly ledgerPath: string
    readonly anchorsPath: string
    readonly privatePath: string
    readonly publicPath: string
    readonly witnessDatabase: string
  },
  options: { readonly witness?: boolean } = {},
): Promise<void> {
  await writeSixKeyConfig(path, sixKeyConfig({
    bootstrap: {
      dataDir: paths.data,
      // The node's single audit trust root: identity, key and pins live in
      // `bootstrap`, outside the signed deployment section.
      trustRoots: {
        audit: {
          ledgerId: LEDGER_ID,
          signingKey: paths.privatePath,
          kid: KID,
          verifyKeys: { [KID]: paths.publicPath },
          // The anchor log and the witness database are node-local facts, so
          // they live beside the signing key — never in the signed deployment
          // section.
          anchors: paths.anchorsPath,
          ...(options.witness === false ? {} : { witness: { database: paths.witnessDatabase } }),
        },
      },
    },
    deploymentConfig: {
      audit: {
        enabled: true,
        mode: 'metadata_only',
        path: paths.ledgerPath,
      },
      // Policy only: cadence and identity resolution live in `bootstrap`.
      auditCheckpoint: {
        enabled: true,
        chainId: CHAIN_ID,
      },
    },
  }))
}

/**
 * Run the producer through the real CLI entry point, in-process. Node's plain
 * resolution would reach the package's stale `lib/` build; vitest maps every
 * workspace import to this tree's TypeScript sources, which is what a built
 * deployment would run. stdout/stderr are captured at the printJson seam.
 */
async function exportPack(configPath: string, out: string, extra: readonly string[] = []): Promise<RunResult> {
  const logs: string[] = []
  const errors: string[] = []
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(entry => String(entry)).join(' '))
  })
  const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(entry => String(entry)).join(' '))
  })
  try {
    await main(['audit', 'export-pack', '--out', out, '--config', configPath, '--json', ...extra])
    return {
      code: process.exitCode ?? 0,
      stdout: logs.find(entry => entry.trimStart().startsWith('{')) ?? logs.join('\n'),
      stderr: errors.join('\n'),
    }
  } finally {
    process.exitCode = 0
    log.mockRestore()
    error.mockRestore()
  }
}

/** Run the dependency-light verifier against a pack. */
function verifyPack(packDir: string, publicPath: string): Promise<RunResult> {
  return spawnNode(verifier, [packDir, '--key', publicPath, '--json'])
}

describe('aifudogs audit export-pack', () => {
  it('produces a real pack that the standalone verifier accepts', async () => {
    const { configPath, publicPath, dir } = await fixture()
    const out = join(dir, 'pack')

    const exported = await exportPack(configPath, out)
    expect(exported.code, exported.stderr).toBe(0)
    expect(JSON.parse(exported.stdout)).toMatchObject({
      ok: true,
      chainId: CHAIN_ID,
      ledgerId: LEDGER_ID,
      kid: KID,
      signed: true,
      records: 3,
      anchors: 1,
      witness: 1,
      members: ['checkpoints.jsonl', 'keys.json', 'records.ndjson', 'witness.jsonl'],
    })

    const verified = await verifyPack(out, publicPath)
    expect(verified.code, verified.stderr).toBe(0)
    expect(JSON.parse(verified.stdout)).toMatchObject({
      ok: true, chainId: CHAIN_ID, ledgerId: LEDGER_ID, kid: KID, members: 4,
    })

    // The pack carries public keys only: no private material ever lands on disk.
    const keys = await readFile(join(out, 'keys.json'), 'utf8')
    expect(keys).not.toContain('PRIVATE KEY')
    expect(keys).toContain('BEGIN PUBLIC KEY')
  })

  it('refuses an empty ledger before writing a pack', async () => {
    const { configPath, ledgerPath, dir } = await fixture()
    await writeFile(ledgerPath, '', 'utf8')
    const out = join(dir, 'pack')

    const result = await exportPack(configPath, out)
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false, error: { stage: 'audit-export' },
    })
    expect(JSON.stringify(result)).toContain('ledger is empty')
    await expect(access(join(out, 'manifest.json'))).rejects.toThrow()
  })

  it('refuses a missing anchor instead of emitting a complete-looking pack', async () => {
    const { configPath, anchorsPath, dir } = await fixture()
    await writeFile(anchorsPath, '', 'utf8')
    const out = join(dir, 'pack')

    const result = await exportPack(configPath, out)
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false, error: { stage: 'audit-export' },
    })
    expect(JSON.stringify(result)).toContain('no checkpoint anchor')
    await expect(access(join(out, 'manifest.json'))).rejects.toThrow()
  })

  it('refuses when no witness copy is configured', async () => {
    const { configPath, dir } = await fixture({ witness: false })
    const out = join(dir, 'pack')

    const result = await exportPack(configPath, out)
    expect(result.code).not.toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false, error: { stage: 'audit-export' },
    })
    expect(JSON.stringify(result)).toContain('no witness copy')
    await expect(access(join(out, 'manifest.json'))).rejects.toThrow()
  })

  it('reports an --unsigned pack honestly, and the verifier refuses it', async () => {
    const { configPath, publicPath, dir } = await fixture()
    const out = join(dir, 'unsigned-pack')

    const exported = await exportPack(configPath, out, ['--unsigned'])
    expect(exported.code, exported.stderr).toBe(0)
    expect(JSON.parse(exported.stdout)).toMatchObject({ ok: true, signed: false })

    const verified = await verifyPack(out, publicPath)
    expect(verified.code).not.toBe(0)
    expect(JSON.parse(verified.stdout).reason).toBe('UNSIGNED_MANIFEST')
  })

})
