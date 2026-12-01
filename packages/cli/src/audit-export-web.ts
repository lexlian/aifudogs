// SPDX-License-Identifier: Apache-2.0
/**
 * The console's signed evidence-pack producer.
 *
 * The CLI (`audit-export-pack.ts`) assembles the same durable material into a
 * directory. The browser needs one download, so this module builds the pack in
 * memory from the same sources — ledger window, signed anchor log, independent
 * witness copy and configured public keys — signs it with the configured
 * checkpoint signer and zips it. A missing signer, witness or anchor is a named
 * refusal; the route never emits a pack that looks complete.
 */

import { Buffer } from 'node:buffer'
import { resolve } from 'node:path'
import { zipSync, strToU8 } from 'fflate'
import { GatewayError } from '@aifudogs/gateway-core'
import {
  AuditLogReader,
  JsonlAnchorStore,
  buildEvidencePack,
  canonicalJson,
  parseCheckpoint,
} from '@aifudogs/gateway-audit'
import type { AuditPackExport, AuditPackWindow, AuditPackExportPort, SqlDatabase } from '@aifudogs/gateway-control'
import { rewritePlaceholders } from '@aifudogs/gateway-control'
import type { EvidencePack } from '@aifudogs/gateway-audit'
import { auditConfig, checkpointConfig, resolvePaths } from './config.ts'
import type { CliConfig, ResolvedCheckpointConfig } from './config.ts'

/** The default window when the caller names none. */
const DEFAULT_LAST = 1_000
/** Hard cap on records in one browser download, whatever the window. */
const MAX_RECORDS = 100_000

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Zip an in-memory evidence pack; the manifest is written from the pack itself. */
export function packToZip(pack: EvidencePack): Uint8Array {
  return zipSync(
    Object.fromEntries([
      ...Object.entries(pack.files).map(([path, text]) => [path, strToU8(text)] as const),
      ['manifest.json', strToU8(`${canonicalJson(pack.manifest)}\n`)],
    ]),
    { level: 6 },
  )
}

function windowOf(input: AuditPackWindow): { from?: number; to?: number; days?: number; label: string } {
  if (input.from !== undefined || input.to !== undefined) {
    const from = input.from ?? 1
    const to = input.to
    return {
      from,
      ...(to === undefined ? {} : { to }),
      label: to === undefined ? `seq ${from} onward` : `seq ${from}–${to}`,
    }
  }
  if (input.days !== undefined) {
    return { days: input.days, label: `last ${input.days} days` }
  }
  const last = input.last ?? DEFAULT_LAST
  return { label: `last ${last} records` }
}

/** The config facts a signed pack needs, resolved once for both helpers. */
interface ExportSources {
  readonly audit: ReturnType<typeof auditConfig>
  readonly checkpoints: ResolvedCheckpointConfig
}

/**
 * Why an export cannot be produced from this config.
 *
 * The admin route answers `501 not_configured` when no port is wired; this
 * helper names the missing piece so a deployment can be fixed without guessing
 * and a test can assert the named state instead of forging a pack.
 */
export interface AuditExportReadiness {
  readonly ready: boolean
  readonly reason?: string
}

/** Resolve the export sources, or name the first missing piece. */
function exportSources(
  config: CliConfig,
  configPath: string,
): { readonly sources?: ExportSources; readonly reason?: string } {
  const dataDir = resolve(resolvePaths(config, configPath).dataDir)
  const audit = auditConfig(config, configPath, dataDir)
  if (!audit.enabled) return { reason: 'audit.enabled is false: the evidence chain is off' }
  const checkpoints = checkpointConfig(config, configPath, dataDir)
  if (checkpoints === undefined) return { reason: 'deploymentConfig.auditCheckpoint is not configured' }
  if (checkpoints.signer === undefined) {
    return { reason: 'bootstrap.trustRoots.audit.signingKey is required for a signed pack' }
  }
  if (checkpoints.witness === undefined) {
    return { reason: 'bootstrap.trustRoots.audit.witness.database is required: a local anchor log is not an independent witness' }
  }
  return { sources: { audit, checkpoints } }
}

/**
 * Inspect the deployment's signed-export configuration without building a pack.
 * @param config - the resolved CLI config.
 * @param configPath - the path it was loaded from.
 * @returns readiness, with the exact missing config key when not ready.
 */
export function auditExportReadiness(config: CliConfig, configPath: string): AuditExportReadiness {
  const { reason } = exportSources(config, configPath)
  return reason === undefined ? { ready: true } : { ready: false, reason }
}

/**
 * Build the export port from the loaded config and the control-plane database.
 * @param config - the resolved CLI config.
 * @param configPath - the path it was loaded from.
 * @param database - the control-plane database holding the witness copy.
 * @returns the port, or undefined when no evidence chain is configured.
 */
export function auditExportOf(
  config: CliConfig,
  configPath: string,
  database: SqlDatabase,
): AuditPackExportPort | undefined {
  const { sources } = exportSources(config, configPath)
  if (sources === undefined) return undefined
  const { audit, checkpoints } = sources
  const { signer, verifyKeys, chainId, ledgerId, anchors, witness } = checkpoints
  if (signer === undefined || witness === undefined) return undefined

  return {
    async exportPack(input: AuditPackWindow): Promise<AuditPackExport> {
      const window = windowOf(input)
      const reader = new AuditLogReader(audit.path)

      // Resolve the window to a bounded set of canonical records. `last` uses
      // the durable head; `days` filters by settlement instant; a seq range is
      // streamed directly by the reader.
      const head = await reader.lastHead()
      const from = window.from ?? (window.days === undefined ? Math.max(1, (head?.seq ?? 0) - (input.last ?? DEFAULT_LAST) + 1) : 1)
      const cutoff = window.days === undefined
        ? undefined
        : Date.now() - window.days * 86_400_000
      const records: string[] = []
      for await (const record of reader.window(from, window.to)) {
        if (cutoff !== undefined && Date.parse(record.at) < cutoff) continue
        if (records.length >= MAX_RECORDS) {
          throw new GatewayError('invalid_request', `the window exceeds ${MAX_RECORDS} records; narrow it and export again`)
        }
        records.push(`${canonicalJson(record)}\n`)
      }
      if (records.length === 0) {
        throw new GatewayError('invalid_request', 'no records fall in the requested window')
      }

      const localAnchors = await new JsonlAnchorStore(anchors).read(chainId)
      if (localAnchors.length === 0) {
        throw new GatewayError('unavailable', `no checkpoint anchor exists for chain ${chainId}`)
      }

      let witnessAnchors
      try {
        // The control-plane database already open at the composition root is
        // the witness store; no second connection and no raw mounted path.
        const rows = await database.all<{ readonly checkpoint: string }>(
          rewritePlaceholders(
            'SELECT checkpoint FROM audit_witness_anchor WHERE chain_id = ? ORDER BY seq ASC',
            database.dialect,
          ),
          [chainId],
        )
        witnessAnchors = rows.map(row => parseCheckpoint(JSON.parse(row.checkpoint)))
      } catch (error) {
        throw new GatewayError('unavailable', `the witness copy could not be read: ${messageOf(error)}`)
      }
      if (witnessAnchors.length === 0) {
        throw new GatewayError('unavailable', `the witness copy has no anchor for chain ${chainId}`)
      }

      const files: Record<string, string> = {
        'records.ndjson': records.join(''),
        'checkpoints.jsonl': `${localAnchors.map(anchor => canonicalJson(anchor)).join('\n')}\n`,
        'witness.jsonl': `${witnessAnchors.map(anchor => canonicalJson(anchor)).join('\n')}\n`,
        'keys.json': `${JSON.stringify({
          alg: 'Ed25519',
          keys: Object.entries(verifyKeys).map(([kid, publicKey]) => ({ kid, publicKey })),
        }, null, 2)}\n`,
      }
      const pack = buildEvidencePack({ chainId, ledgerId, files, signer, now: new Date() })
      const bytes = packToZip(pack)
      return {
        format: 'zip',
        filename: `audit-pack-${chainId}-${Date.now()}.zip`,
        base64: Buffer.from(bytes).toString('base64'),
        bytes: bytes.byteLength,
        records: records.length,
        signed: true,
        kid: pack.manifest.kid,
        window: window.label,
      }
    },
  }
}
