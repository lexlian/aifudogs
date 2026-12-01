// SPDX-License-Identifier: Apache-2.0
/**
 * Frozen route test set + offline replay.
 *
 * Every fixture here is a REAL signed pack carrying REAL AuditChain
 * records and a publishCheckpoint anchor, written to disk. The replay tool runs
 * in a separate Node process, imports no gateway package and starts no gateway.
 * The frozen set it reads is the committed config/frozen-route-test-set.json,
 * hash-pinned by config/frozen-route-test-set.sha256.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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

const run = promisify(execFile)
const replayCli = fileURLToPath(new URL('../../scripts/replay-route-evidence.mjs', import.meta.url))
const testSetPath = fileURLToPath(new URL('../../config/frozen-route-test-set.json', import.meta.url))
const pinPath = fileURLToPath(new URL('../../config/frozen-route-test-set.sha256', import.meta.url))

const ALICE = generateEd25519KeyPair()
const NOW = new Date('2026-11-19T12:00:00.000Z')
const CHAIN_ID = 'chain-route-evidence'
const LEDGER_ID = 'dp-route-evidence'
const KID = 'audit-1'
const signer = new Ed25519Signer({ privateKey: ALICE.privateKeyPem, kid: KID })

const directories: string[] = []
afterEach(async () => {
  while (directories.length > 0) await rm(directories.pop()!, { recursive: true, force: true })
})

interface Candidate {
  readonly model: string
  readonly provider?: string
  readonly target?: string
  readonly selected: boolean
  readonly reason?: string
}

interface FrozenCase {
  readonly id: string
  readonly requestId: string
  readonly requestedModel: string
  readonly principal: {
    readonly tenant: string
    readonly principalId: string
    readonly keyId: string
    readonly principalType?: string
    readonly dataRegion?: string
  }
  readonly dataClass: string
  readonly expected: {
    readonly servedModel: string
    readonly provider: string
    readonly routeReason: string
    readonly candidatesDigest?: string
  }
}

interface FrozenSet {
  readonly schemaVersion: number
  readonly frozenAt: string
  readonly cases: readonly FrozenCase[]
}

/** The candidate sets that produced the pinned digests in the frozen set. */
const CANDIDATES: Readonly<Record<string, readonly Candidate[]>> = {
  'route-chat-default': [
    { model: 'chat-2026-00', provider: 'p0', target: 'p0:chat-2026-00', selected: true, reason: 'registry:v_chat' },
    { model: 'chat-2026-01', provider: 'p1', target: 'p1:chat-2026-01', selected: false, reason: 'registry:v_chat' },
  ],
  'route-code-tier': [
    { model: 'code-2026-02', provider: 'p-gpu', target: 'p-gpu:code-2026-02', selected: true, reason: 'capability:code' },
    { model: 'chat-2026-00', provider: 'p0', target: 'p0:chat-2026-00', selected: false, reason: 'capability:code' },
  ],
  'route-restricted-residency': [
    { model: 'eu-restricted-2026-00', provider: 'p-eu', target: 'p-eu:eu-restricted-2026-00', selected: true, reason: 'policy:residency:eu' },
  ],
  'route-failover': [
    { model: 'chat-2026-00', provider: 'p0', target: 'p0:chat-2026-00', selected: false, reason: 'registry:v_chat' },
    { model: 'chat-2026-01', provider: 'p1', target: 'p1:chat-2026-01', selected: true, reason: 'failover:primary-unavailable' },
  ],
}

function canonical(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string': return JSON.stringify(value)
    case 'boolean': return value ? 'true' : 'false'
    case 'number': return JSON.stringify(value)
    case 'object': break
    default: throw new Error(`no canonical form for ${typeof value}`)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value as object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
    .join(',')}}`
}

const digestOf = (value: unknown): string => createHash('sha256').update(canonical(value), 'utf8').digest('hex')

interface ReplayResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Spawn the replay tool in a separate Node process; capture both streams. */
async function replay(args: readonly string[]): Promise<ReplayResult> {
  try {
    const { stdout, stderr } = await run(process.execPath, [replayCli, ...args], { timeout: 60_000 })
    return { code: 0, stdout, stderr }
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string }
    return { code: failure.code ?? 1, stdout: failure.stdout ?? '', stderr: failure.stderr ?? '' }
  }
}

interface PackOptions {
  /** Which frozen cases to write as records; defaults to every case. */
  readonly cases?: readonly FrozenCase[]
  /** Skip these case ids entirely (a missing frozen case). */
  readonly omit?: readonly string[]
  /** Replace a case's recorded servedModel (a drift from the frozen set). */
  readonly servedModelOverride?: { readonly id: string; readonly value: string }
  /** Replace a case's recorded candidate set (a candidate-set drift). */
  readonly candidatesOverride?: { readonly id: string; readonly value: readonly Candidate[] }
}

/** Build a clean, signed pack whose records match the frozen cases. */
async function buildPack(options: PackOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'afd-route-evidence-'))
  directories.push(root)
  const packDir = join(root, 'pack')
  const chain = new AuditChain({ clock: () => NOW, mode: 'metadata_only' })
  const cases = options.cases ?? frozen.cases

  for (const testCase of cases) {
    if (options.omit?.includes(testCase.id)) continue
    const servedModel =
      options.servedModelOverride?.id === testCase.id ? options.servedModelOverride.value : testCase.expected.servedModel
    const candidates =
      options.candidatesOverride?.id === testCase.id ? options.candidatesOverride.value : CANDIDATES[testCase.id]
    chain.append({
      type: 'inference.request',
      actor: testCase.principal.principalId,
      action: 'chat:complete',
      target: testCase.requestedModel,
      requestId: testCase.requestId,
      orgId: testCase.principal.tenant,
      outcome: 'allow',
      metadata: {
        model: testCase.requestedModel,
        servedModel,
        upstreamModel: servedModel,
        provider: testCase.expected.provider,
        routeReason: testCase.expected.routeReason,
        ...(candidates === undefined ? {} : { candidates }),
        dataClass: testCase.dataClass,
        principalType: testCase.principal.principalType,
        ...(testCase.principal.dataRegion === undefined ? {} : { dataRegion: testCase.principal.dataRegion }),
        keyId: testCase.principal.keyId,
      },
      input: `user: replay ${testCase.id}`,
    })
  }

  const records = [...chain.records()]
  const head = chain.head()
  if (head === null) throw new Error('the chain has no records')
  const checkpoints = [publishCheckpoint({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, head, at: NOW, signer })]
  const files: Record<string, string> = {
    'records.ndjson': records.map((record) => JSON.stringify(record)).join('\n') + '\n',
    'checkpoints.jsonl': checkpoints.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
    'witness.jsonl': checkpoints.map((checkpoint) => `${JSON.stringify(checkpoint)}\n`).join(''),
    'keys.json': `${JSON.stringify({ keys: [{ kid: KID, publicKey: ALICE.publicKeyPem }] })}\n`,
  }
  await writeEvidencePack(
    packDir,
    buildEvidencePack({ chainId: CHAIN_ID, ledgerId: LEDGER_ID, files, signer, now: NOW }),
  )
  return { root, packDir, records, files }
}

const frozen = JSON.parse(await readFile(testSetPath, 'utf8')) as FrozenSet

interface Verdict {
  readonly ok: boolean
  readonly reason?: string
  readonly message?: string
  readonly verifierReason?: string
  readonly summary?: { readonly total: number; readonly passed: number; readonly failed: number }
  readonly cases?: readonly {
    readonly id: string
    readonly pass: boolean
    readonly failures?: readonly string[]
  }[]
}

const verdictOf = (result: ReplayResult): Verdict => JSON.parse(result.stdout) as Verdict

describe('frozen route test set + offline replay', () => {
  it('the committed candidate digests match the candidate sets used by the fixtures', () => {
    for (const testCase of frozen.cases) {
      const candidates = CANDIDATES[testCase.id]
      if (testCase.expected.candidatesDigest === undefined) {
        expect(candidates, `${testCase.id} pins no digest`, candidates).toBeUndefined()
      } else {
        expect(digestOf(candidates), testCase.id).toBe(testCase.expected.candidatesDigest)
      }
    }
  })

  it('exits 0 with every frozen case passing against a clean signed pack', async () => {
    const { packDir } = await buildPack()
    const result = await replay([packDir])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('verdict: PASS')
    const verdict = await replay([packDir, '--json']).then(verdictOf)
    expect(verdict.ok).toBe(true)
    expect(verdict.summary).toEqual({ total: frozen.cases.length, passed: frozen.cases.length, failed: 0 })
    expect(verdict.cases?.every((entry) => entry.pass)).toBe(true)
  })

  it('names the case and exits non-zero when the recorded served model drifts', async () => {
    const { packDir } = await buildPack({
      servedModelOverride: { id: 'route-failover', value: 'chat-2026-00' },
    })
    const json = await replay([packDir, '--json'])
    expect(json.code).not.toBe(0)
    const verdict = verdictOf(json)
    expect(verdict.ok).toBe(false)
    const failed = verdict.cases?.find((entry) => entry.id === 'route-failover')
    expect(failed?.pass).toBe(false)
    expect(failed?.failures?.join(' ')).toContain('servedModel')
    // The human report names the offending case too.
    const text = await replay([packDir])
    expect(text.code).not.toBe(0)
    expect(text.stdout).toContain('[FAIL] route-failover')
  })

  it('detects a candidate-set drift through the pinned digest', async () => {
    const { packDir } = await buildPack({
      candidatesOverride: {
        id: 'route-chat-default',
        value: [...CANDIDATES['route-chat-default']!].reverse(),
      },
    })
    const verdict = await replay([packDir, '--json']).then(verdictOf)
    expect(verdict.ok).toBe(false)
    const failed = verdict.cases?.find((entry) => entry.id === 'route-chat-default')
    expect(failed?.failures?.join(' ')).toContain('candidatesDigest')
  })

  it('exits non-zero on a tampered pack (the chain verifier refuses it)', async () => {
    const { packDir } = await buildPack()
    const recordsPath = join(packDir, 'records.ndjson')
    const original = await readFile(recordsPath, 'utf8')
    await writeFile(recordsPath, original.replace('"chat-2026-00"', '"chat-2026-99"'), 'utf8')
    const result = await replay([packDir, '--json'])
    expect(result.code).not.toBe(0)
    const verdict = verdictOf(result)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toBe('INVALID_PACK')
    expect(verdict.verifierReason).toBe('MEMBER_HASH_MISMATCH')
  })

  it('exits non-zero when the frozen test set no longer matches its pinned hash', async () => {
    const { packDir } = await buildPack()
    const root = await mkdtemp(join(tmpdir(), 'afd-route-tampered-set-'))
    directories.push(root)
    const copiedSet = join(root, 'frozen-copy.json')
    await copyFile(testSetPath, copiedSet)
    await copyFile(pinPath, `${copiedSet.slice(0, -5)}.sha256`)
    const edited = JSON.parse(await readFile(copiedSet, 'utf8')) as FrozenSet
    edited.cases[0]!.expected.servedModel = 'not-the-served-model'
    await writeFile(copiedSet, JSON.stringify(edited, null, 2) + '\n', 'utf8')

    const result = await replay([packDir, '--test-set', copiedSet, '--json'])
    expect(result.code).not.toBe(0)
    const verdict = verdictOf(result)
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toBe('TEST_SET_HASH_MISMATCH')
  })

  it('exits non-zero and names the case when a frozen case has no record', async () => {
    const { packDir } = await buildPack({ omit: ['route-code-tier'] })
    const json = await replay([packDir, '--json'])
    expect(json.code).not.toBe(0)
    const verdict = verdictOf(json)
    const missing = verdict.cases?.find((entry) => entry.id === 'route-code-tier')
    expect(missing?.pass).toBe(false)
    expect(missing?.failures?.join(' ')).toContain('no decision record')
  })
})
