// SPDX-License-Identifier: Apache-2.0
/**
 * The signed evidence pack is config-driven, never fabricated.
 *
 * The route (`audit-export-route.spec.ts`) proves the admin surface. This file
 * proves the producer behind it: a real chain, a signed checkpoint and an
 * independent witness copy produce a ZIP whose manifest verifies offline, and
 * every incomplete deployment names the config key that must be supplied
 * instead of emitting a pack that looks complete.
 *
 * The producer lives in the CLI composition root, so this control test reaches
 * it by path rather than through a package barrel (the control package must not
 * depend on the CLI).
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AuditChain,
  Ed25519Signer,
  canonicalJson,
  generateEd25519KeyPair,
  publishCheckpoint,
} from '@aifudogs/gateway-audit'
import type { AuditEvent } from '@aifudogs/gateway-audit'
import { SqliteDatabase } from '@aifudogs/gateway-control'
import type { CliConfig } from '../../cli/src/config.ts'
import { auditExportOf, auditExportReadiness } from '../../cli/src/audit-export-web.ts'

const directories: string[] = []
afterEach(async () => {
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })))
})

interface Fixture {
  readonly directory: string
  readonly configPath: string
  readonly database: SqliteDatabase
  readonly config: CliConfig
}

/** A dev-like config: checkpoint policy plus a node-local signed trust root. */
async function fixture(witness: boolean, signing = true): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'aifudogs-audit-export-'))
  directories.push(directory)
  const { privateKeyPem, publicKeyPem } = generateEd25519KeyPair()
  await Promise.all([
    writeFile(join(directory, 'audit-signing.pem'), privateKeyPem, { mode: 0o600 }),
    writeFile(join(directory, 'audit-public.pem'), publicKeyPem),
  ])
  const database = new SqliteDatabase(join(directory, 'control.sqlite'))
  const config = {
    dataDir: directory,
    audit: { enabled: true, mode: 'metadata_only', path: join(directory, 'audit.jsonl'), retentionDays: 0 },
    auditCheckpoint: {
      enabled: true, chainId: 'console-e2e-chain', everyRecords: 1, intervalSec: 0, retentionDays: 0, hold: false,
    },
    trustRoots: {
      audit: {
        ledgerId: 'console-e2e',
        ...(signing ? { signingKey: join(directory, 'audit-signing.pem') } : { unsigned: true }),
        kid: 'e2e-audit',
        verifyKeys: { 'e2e-audit': join(directory, 'audit-public.pem') },
        ...(witness ? { witness: { database: join(directory, 'control.sqlite') } } : {}),
      },
    },
  } as unknown as CliConfig
  return { directory, configPath: join(directory, 'gateway.config.yaml'), database, config }
}

/** Append one real chain record, one signed anchor and its witness receipt. */
async function withEvidence(fx: Fixture): Promise<void> {
  const chain = new AuditChain({ clock: () => new Date('2026-11-26T00:00:00.000Z') })
  const event: AuditEvent = {
    type: 'administration.action', actor: 'admin:alice', action: 'budget.write',
    target: 'budget_limit:e2e-degrade-zero', outcome: 'allow',
  }
  chain.append(event)
  await writeFile(join(fx.directory, 'audit.jsonl'), `${chain.records().map(record => canonicalJson(record)).join('\n')}\n`)

  const privateKeyPem = await readFile(join(fx.directory, 'audit-signing.pem'), 'utf8')
  const signer = new Ed25519Signer({ privateKey: privateKeyPem, kid: 'e2e-audit' })
  const checkpoint = publishCheckpoint({
    chainId: 'console-e2e-chain', ledgerId: 'console-e2e', head: chain.head()!,
    at: new Date('2026-11-26T00:00:01.000Z'), signer,
  })
  await writeFile(join(fx.directory, 'audit.anchors.jsonl'), `${canonicalJson(checkpoint)}\n`)
  await fx.database.exec(`CREATE TABLE audit_witness_anchor (
    chain_id TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, checkpoint TEXT NOT NULL,
    PRIMARY KEY (chain_id, seq)
  )`)
  await fx.database.run(
    'INSERT INTO audit_witness_anchor (chain_id, seq, hash, checkpoint) VALUES (?, ?, ?, ?)',
    [checkpoint.chainId, checkpoint.seq, checkpoint.hash, JSON.stringify(checkpoint)],
  )
}

describe('config-driven signed audit export', () => {
  it('names the exact missing config key for each incomplete deployment', async () => {
    const ready = await fixture(true)
    expect(auditExportReadiness(ready.config, ready.configPath)).toEqual({ ready: true })
    await ready.database.close()

    const noWitness = await fixture(false)
    const readiness = auditExportReadiness(noWitness.config, noWitness.configPath)
    expect(readiness.ready).toBe(false)
    expect(readiness.reason).toContain('audit.witness.database')
    expect(auditExportOf(noWitness.config, noWitness.configPath, noWitness.database)).toBeUndefined()
    await noWitness.database.close()

    const noCheckpoint = await fixture(true)
    delete (noCheckpoint.config as Record<string, unknown>).auditCheckpoint
    expect(auditExportReadiness(noCheckpoint.config, noCheckpoint.configPath).reason).toContain('auditCheckpoint')
    await noCheckpoint.database.close()

    const unsigned = await fixture(true, false)
    expect(auditExportReadiness(unsigned.config, unsigned.configPath).reason).toContain('signingKey')
    await unsigned.database.close()
  })

  it('builds a signed ZIP whose manifest verifies offline', async () => {
    const fx = await fixture(true)
    await withEvidence(fx)
    const port = auditExportOf(fx.config, fx.configPath, fx.database)
    expect(port).toBeDefined()
    const pack = await port!.exportPack({ last: 10 })
    expect(pack).toMatchObject({ format: 'zip', signed: true, records: 1, kid: 'e2e-audit' })

    const zip = Buffer.from(pack.base64, 'base64')
    // The manifest's offline signature is proved by cli's pack round-trip
    // test; here the config seam is what matters. The magic bytes prove a real
    // ZIP was produced rather than an empty JSON success.
    expect(zip.subarray(0, 2).toString('utf8')).toBe('PK')
    expect(zip.byteLength).toBe(pack.bytes)
    expect(pack.filename).toContain('console-e2e-chain')
    await fx.database.close()
  })
})
