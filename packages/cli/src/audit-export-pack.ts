// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs audit export-pack` — the composition-root producer of the signed
 * portable evidence pack.
 *
 * The pack library and the dependency-light verifier existed, but nothing
 * produced a pack. This command closes that loop: it reads the DURABLE
 * evidence the gateway already writes — the rotating ledger, the signed anchor
 * log, the control plane's witness copy of that log, and the configured public
 * keys — then hands them to `buildEvidencePack`/`writeEvidencePack`.
 *
 * Fail closed: an empty ledger, no anchor for the chain, no configured
 * witness, an unreachable/empty witness database, or no signing key is a named
 * refusal. It never emits a pack that looks complete while an anchor or a
 * witness is missing. The private signing key is read from the operator's path
 * and never written into the pack — only public keys go into `keys.json`.
 *
 * The argument parser lives in `args.ts` with every other command, so `audit`
 * appears in `--help` and its `--json` output is covered by the schema gate.
 * Everything heavy is behind a dynamic import in the runner.
 */

import { createPublicKey } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { AUDIT_EXPORT_PACK_USAGE } from './args.ts'
import type { AuditExportPackCommand } from './args.ts'
import { printJson } from './output.ts'

/** A stable, human-readable cause without a stack trace. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run the export. Returns an exit code; a refusal is printed in the active
 * output mode and never throws through to `main`.
 */
export async function runAuditExportPack(command: AuditExportPackCommand): Promise<number> {
  /** Fail closed with a named diagnostic in either output mode. */
  const refuse = (
    cause: string,
    expected: string,
    received: string,
    next: string,
  ): number => {
    const error = { stage: 'audit-export', cause, expected, received, next }
    if (command.json) printJson({ ok: false, error })
    else {
      console.error(`aifudogs audit export-pack: ${cause}`)
      console.error(`  expected: ${expected}`)
      console.error(`  received: ${received}`)
      console.error(`  next: ${next}`)
    }
    return 1
  }

  if (command.out === undefined || command.out.length === 0) {
    return refuse('--out <dir> is required', 'a destination directory', 'none', AUDIT_EXPORT_PACK_USAGE)
  }

  // Existing config resolution only: no second source of truth for paths.
  const { loadConfig, auditConfig, checkpointConfig, resolvePaths } = await import('./config.ts')
  const loaded = loadConfig(command.config)
  const dataDir = resolve(resolvePaths(loaded.config, loaded.path).dataDir)
  const audit = auditConfig(loaded.config, loaded.path, dataDir)
  if (!audit.enabled) {
    return refuse('the audit ledger is disabled', 'audit.enabled != false', 'audit.enabled: false',
      'enable audit in gateway.config.yaml')
  }
  const checkpoints = checkpointConfig(loaded.config, loaded.path, dataDir)
  if (checkpoints === undefined) {
    return refuse('checkpoint publication is not configured', 'an audit.checkpoint section',
      'no checkpoint configuration', 'configure audit.checkpoint before exporting a pack')
  }
  // Without a witness copy the pack cannot prove the anchor was not
  // rewritten beside the ledger. Refuse rather than shipping a partial pack.
  if (checkpoints.witness === undefined) {
    return refuse('no witness copy is configured', 'audit.checkpoint.witness.database',
      'no witness configuration', 'set audit.checkpoint.witness.database to the control database')
  }

  // These packages are loaded only for this command (see the module header).
  const {
    AuditLogReader,
    Ed25519Signer,
    JsonlAnchorStore,
    buildEvidencePack,
    canonicalJson,
    writeEvidencePack,
  } = await import('@aifudogs/gateway-audit')

  // 1. The canonical record window. The reader includes rotated segments and
  //    never loads a whole file into memory; we normalize each record to the
  //    same canonical JSON the ledger itself uses.
  const records = []
  for await (const record of new AuditLogReader(audit.path).streamAll()) records.push(record)
  if (records.length === 0) {
    return refuse('the audit ledger is empty', 'at least one durable audit record', '0 records',
      'run traffic through the gateway so an anchor can be published')
  }
  const recordsNdjson = records.map(record => `${canonicalJson(record)}\n`).join('')

  // 2. The signed anchor log for this chain — the truncation control.
  const anchors = await new JsonlAnchorStore(checkpoints.anchors).read(checkpoints.chainId)
  if (anchors.length === 0) {
    return refuse(`no checkpoint anchor exists for chain ${checkpoints.chainId}`,
      'at least one anchor in audit.checkpoint.anchors', '0 anchors',
      'let the gateway publish a checkpoint (audit.checkpoint.everyRecords) before exporting')
  }
  const checkpointsJsonl = anchors.map(anchor => `${canonicalJson(anchor)}\n`).join('')

  // 3. The verifier's witness copy of that log, read through the existing
  //    SqlAuditWitness seam over the configured control database.
  let witnessCheckpoints
  try {
    await access(checkpoints.witness.database)
    const { SqliteDatabase } = await import('@aifudogs/gateway-control')
    const { SqlAuditWitness } = await import('./control.ts')
    const database = new SqliteDatabase(checkpoints.witness.database)
    try {
      witnessCheckpoints = await new SqlAuditWitness(database).read(checkpoints.chainId)
    } finally {
      await database.close()
    }
  } catch (error) {
    return refuse('the witness copy is unreachable', 'a readable witness SQLite database',
      messageOf(error), 'fix audit.checkpoint.witness.database')
  }
  if (witnessCheckpoints.length === 0) {
    return refuse(`the witness copy has no receipt for chain ${checkpoints.chainId}`,
      'at least one witness anchor', '0 witness anchors',
      'check that the data plane publishes checkpoints to the configured witness database')
  }
  const witnessJsonl = witnessCheckpoints.map(anchor => `${canonicalJson(anchor)}\n`).join('')

  // 4. Signer resolution: explicit --key > configured checkpoint signer >
  //    explicit --unsigned. Nothing embeds a private key in the pack.
  const kid = checkpoints.signer?.kid ?? Object.keys(checkpoints.verifyKeys)[0] ?? 'audit'
  let privatePem: string | undefined
  let signer
  if (command.unsigned) {
    signer = { alg: 'Ed25519' as const, kid, sign: () => '' }
  } else if (command.key !== undefined) {
    try {
      privatePem = await readFile(command.key, 'utf8')
    } catch (error) {
      return refuse('the signing key is unreadable', `a readable Ed25519 private key at ${command.key}`,
        messageOf(error), 'fix --key or configure audit.checkpoint.signingKey')
    }
    try {
      signer = new Ed25519Signer({ privateKey: privatePem, kid })
    } catch (error) {
      return refuse('the signing key is not an Ed25519 private key', 'a PKCS#8 Ed25519 private key',
        messageOf(error), 'generate one with `openssl genpkey -algorithm ed25519`')
    }
  } else if (checkpoints.signer !== undefined) {
    signer = checkpoints.signer
  } else {
    return refuse('no signing key is available', 'audit.checkpoint.signingKey, --key or --unsigned',
      'none', 'pass --key <private.pem> or --unsigned')
  }

  // 5. Public keys only. `verifyKeys` is already SPKI PEM; an explicit --key
  //    contributes its public half, derived locally (never the private PEM).
  const publicKeys: Record<string, string> = { ...checkpoints.verifyKeys }
  if (privatePem !== undefined) {
    const derived = createPublicKey(privatePem).export({ type: 'spki', format: 'pem' }).toString()
    const configured = publicKeys[kid]
    if (configured !== undefined && configured.trim() !== derived.trim()) {
      return refuse(`--key does not match the configured verifyKeys[${kid}] public key`,
        'a signing key whose public half is the trusted key', 'a different Ed25519 key',
        'pass the private key that matches audit.checkpoint.verifyKeys, or update the trust root')
    }
    if (configured === undefined) publicKeys[kid] = derived
  }
  if (!command.unsigned && Object.keys(publicKeys).length === 0) {
    return refuse('no public key is configured for the signer',
      'audit.checkpoint.verifyKeys or --key', 'none',
      'configure the SPKI PEM public key so an auditor can verify the pack')
  }
  const keysJson = `${JSON.stringify({
    alg: 'Ed25519',
    keys: Object.entries(publicKeys).map(([keyKid, publicKey]) => ({ kid: keyKid, publicKey })),
  }, null, 2)}\n`

  // 6. Build and write the pack.
  const pack = buildEvidencePack({
    chainId: checkpoints.chainId,
    ledgerId: checkpoints.ledgerId,
    files: {
      'records.ndjson': recordsNdjson,
      'checkpoints.jsonl': checkpointsJsonl,
      'witness.jsonl': witnessJsonl,
      'keys.json': keysJson,
    },
    signer,
    now: new Date(),
  })
  const out = resolve(command.out)
  await writeEvidencePack(out, pack)

  const summary = {
    ok: true,
    out,
    chainId: checkpoints.chainId,
    ledgerId: checkpoints.ledgerId,
    kid,
    signed: !command.unsigned,
    members: pack.manifest.members.map(member => member.path),
    records: records.length,
    anchors: anchors.length,
    witness: witnessCheckpoints.length,
  }
  if (command.json) printJson(summary)
  else {
    console.log(`exported ${summary.members.length} members to ${out}`)
    console.log(`chain ${checkpoints.chainId} by ${checkpoints.ledgerId}, signed by ${kid}${command.unsigned ? ' (UNSIGNED)' : ''}`)
    console.log(`records ${records.length}, anchors ${anchors.length}, witness receipts ${witnessCheckpoints.length}`)
  }
  return 0
}
