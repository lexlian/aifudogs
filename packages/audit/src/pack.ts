// SPDX-License-Identifier: Apache-2.0
/**
 * Signed portable evidence pack.
 *
 * `export.ts` streams SIEM NDJSON; it is not a portable artifact. A pack is one
 * directory: `manifest.json` plus member files (`records.ndjson`,
 * `checkpoints.jsonl`, `witness.jsonl`, `keys.json`, and later the optional
 * `control-map.json` / `test-set.json`). The manifest lists every member's
 * path, SHA-256 and UTF-8 byte length and is signed with an Ed25519
 * {@link CheckpointSigner}. It never lists or signs itself.
 *
 * The signed bytes are deliberately small and reproducible with `node:crypto`
 * alone: the UTF-8 text of sorted `path:sha256\n` lines, one per member, in
 * path order. `canonicalJson` is **not** part of the signature — a standalone
 * verifier must be able to reproduce those bytes without importing
 * this package. Metadata (`chainId`, `ledgerId`, `createdAt`) is outside the
 * signature by contract; `kid` is bound through the verifier's key selection.
 *
 * Verification fails closed: a missing verifier, an unsigned manifest,
 * an unknown `kid`, a bad signature, or any added, removed, renamed or mutated
 * member returns a machine-readable refusal — never a green pass on missing
 * evidence.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { sha256Hex } from './canonical.ts'
import type { CheckpointSigner, CheckpointVerifier } from './checkpoint.ts'

/** The filename the manifest occupies in a pack directory. */
export const EVIDENCE_PACK_MANIFEST_PATH = 'manifest.json'

/** The manifest schema version written by this package. */
export const EVIDENCE_PACK_VERSION = 1

/** Raised when a pack cannot be built (a bad signer or an illegal member set). */
export class EvidencePackError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EvidencePackError'
  }
}

/** One integrity entry in a pack manifest. */
export interface EvidencePackMember {
  /** The member's filename, relative to the pack directory. */
  readonly path: string
  /** Lowercase hex SHA-256 over the member's UTF-8 bytes. */
  readonly sha256: string
  /** UTF-8 byte length of the member text (not JS string length). */
  readonly bytes: number
}

/** The signed descriptor of a pack. Serialized verbatim as `manifest.json`. */
export interface EvidencePackManifest {
  /** {@link EVIDENCE_PACK_VERSION}. */
  readonly version: typeof EVIDENCE_PACK_VERSION
  /** The chain the records belong to. */
  readonly chainId: string
  /** The producer that wrote the chain. */
  readonly ledgerId: string
  /** ISO-8601 creation time, informational. */
  readonly createdAt: string
  /** Signature algorithm — always `Ed25519`. */
  readonly alg: 'Ed25519'
  /** The signing key identity, selected by the verifier. */
  readonly kid: string
  /** Base64 Ed25519 signature over {@link evidencePackSigningPayload}. */
  readonly signature: string
  /** Every member, sorted by `path`; the manifest itself is excluded. */
  readonly members: readonly EvidencePackMember[]
}

/** A pack in memory: the manifest plus the member files (no `manifest.json` key). */
export interface EvidencePack {
  readonly manifest: EvidencePackManifest
  readonly files: Readonly<Record<string, string>>
}

/** Input for {@link buildEvidencePack}. */
export interface BuildEvidencePackOptions {
  /** The chain the records belong to. */
  readonly chainId: string
  /** The producer that wrote the chain. */
  readonly ledgerId: string
  /** Member filename → UTF-8 text; must not include `manifest.json`. */
  readonly files: Readonly<Record<string, string>>
  /** The Ed25519 signer; its `kid` is recorded on the manifest. */
  readonly signer: CheckpointSigner
  /** Creation time; defaults to now. */
  readonly now?: Date
}

/** Machine-readable reasons a pack manifest can fail verification. */
export type EvidencePackVerifyReason =
  | 'MISSING_VERIFIER'
  | 'UNSIGNED_MANIFEST'
  | 'INVALID_MANIFEST'
  | 'UNKNOWN_KID'
  | 'BAD_SIGNATURE'
  | 'MEMBER_MISSING'
  | 'MEMBER_ADDED'
  | 'MEMBER_HASH_MISMATCH'
  | 'MEMBER_BYTES_MISMATCH'

/** The fail-closed result of {@link verifyEvidencePackManifest}. */
export type EvidencePackVerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: EvidencePackVerifyReason; readonly member?: string }

/** Compare paths by UTF-16 code unit — the same order as `canonicalJson`. */
function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

/**
 * The exact bytes covered by the manifest signature.
 *
 * One `path:sha256\n` line per member, sorted by path, with a trailing newline
 * on every line including the last. This is the wire contract for a `node:crypto`
 * verifier; do not switch it to canonical JSON.
 * @param members - the manifest members (order is normalized here).
 * @returns the UTF-8 text that was signed.
 */
export function evidencePackSigningPayload(members: readonly EvidencePackMember[]): string {
  return [...members].sort(byPath).map((member) => `${member.path}:${member.sha256}\n`).join('')
}

/**
 * Build a signed evidence pack from member text.
 * @param input - identity, member files and the signing key.
 * @returns the manifest and member files, both in memory.
 * @throws EvidencePackError - for a signer without a `kid`, a non-Ed25519
 *   signer, or a member set that would collide with the manifest.
 */
export function buildEvidencePack(input: BuildEvidencePackOptions): EvidencePack {
  const { chainId, ledgerId, files, signer } = input
  if (signer.kid === undefined || signer.kid.length === 0) {
    throw new EvidencePackError('an evidence pack needs a signing key `kid`')
  }
  if (signer.alg !== undefined && signer.alg !== 'Ed25519') {
    throw new EvidencePackError(`unsupported evidence pack signature algorithm: ${signer.alg}`)
  }
  if (Object.hasOwn(files, EVIDENCE_PACK_MANIFEST_PATH)) {
    throw new EvidencePackError(`the member files must not include \`${EVIDENCE_PACK_MANIFEST_PATH}\``)
  }

  const members = Object.entries(files)
    .map(([path, text]) => ({ path, sha256: sha256Hex(text), bytes: Buffer.byteLength(text, 'utf8') }))
    .sort(byPath)
  const signature = signer.sign(evidencePackSigningPayload(members))
  const manifest: EvidencePackManifest = {
    version: EVIDENCE_PACK_VERSION,
    chainId,
    ledgerId,
    createdAt: (input.now ?? new Date()).toISOString(),
    alg: 'Ed25519',
    kid: signer.kid,
    signature,
    members,
  }
  return { manifest, files: { ...files } }
}

/**
 * Verify a manifest against member text and a trusted verifier.
 *
 * The `files` map is the member files only — `manifest.json` is excluded by
 * contract. Every failure returns a refusal with a stable `reason` (and the
 * offending `member` when one is at fault); nothing throws on bad input.
 * @param manifest - the parsed `manifest.json`.
 * @param files - member filename → UTF-8 text, as read from the pack directory.
 * @param verifier - the trusted verifier for the manifest's `kid`.
 * @returns `{ ok: true }` only when every check passes.
 */
export function verifyEvidencePackManifest(
  manifest: EvidencePackManifest,
  files: Readonly<Record<string, string>>,
  verifier: CheckpointVerifier | undefined | null,
): EvidencePackVerifyResult {
  if (verifier === undefined || verifier === null) return refusal('MISSING_VERIFIER')
  if (manifest === null || typeof manifest !== 'object') return refusal('INVALID_MANIFEST')
  if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
    return refusal('UNSIGNED_MANIFEST')
  }
  if (
    manifest.version !== EVIDENCE_PACK_VERSION ||
    manifest.alg !== 'Ed25519' ||
    typeof manifest.kid !== 'string' ||
    manifest.kid.length === 0 ||
    !Array.isArray(manifest.members) ||
    !manifest.members.every(
      (member) =>
        typeof member.path === 'string' &&
        typeof member.sha256 === 'string' &&
        typeof member.bytes === 'number',
    ) ||
    files === null ||
    typeof files !== 'object'
  ) {
    return refusal('INVALID_MANIFEST')
  }

  // A keyring refuses a kid it does not hold; a single-key verifier refuses a
  // different identity. Either way an unrecognized kid is never a pass.
  const keyring = verifier as CheckpointVerifier & { readonly verifierFor?: (kid: string | undefined) => unknown }
  if (typeof keyring.verifierFor === 'function' && keyring.verifierFor(manifest.kid) === undefined) {
    return refusal('UNKNOWN_KID')
  }
  const identified = verifier as CheckpointVerifier & { readonly kid?: string }
  if (typeof identified.kid === 'string' && identified.kid !== manifest.kid) {
    return refusal('UNKNOWN_KID')
  }

  if (!verifier.verify(evidencePackSigningPayload(manifest.members), manifest.signature, manifest.kid)) {
    return refusal('BAD_SIGNATURE')
  }

  const members = [...manifest.members].sort(byPath)
  const manifestPaths = new Set(members.map((member) => member.path))
  if (manifestPaths.size !== members.length) return refusal('INVALID_MANIFEST')
  for (const path of Object.keys(files)) {
    if (!manifestPaths.has(path)) return refusal('MEMBER_ADDED', path)
  }
  for (const member of members) {
    const text = files[member.path]
    if (text === undefined) return refusal('MEMBER_MISSING', member.path)
    if (sha256Hex(text) !== member.sha256) return refusal('MEMBER_HASH_MISMATCH', member.path)
    if (Buffer.byteLength(text, 'utf8') !== member.bytes) return refusal('MEMBER_BYTES_MISMATCH', member.path)
  }
  return { ok: true }
}

/** Build a refusal result without an `undefined` `member` field. */
function refusal(reason: EvidencePackVerifyReason, member?: string): EvidencePackVerifyResult {
  return member === undefined ? { ok: false, reason } : { ok: false, reason, member }
}

/**
 * Write a pack to a directory as `manifest.json` plus member files.
 * @param dir - the destination directory (created when missing).
 * @param pack - the in-memory pack from {@link buildEvidencePack}.
 */
export async function writeEvidencePack(dir: string, pack: EvidencePack): Promise<void> {
  await mkdir(dir, { recursive: true })
  await Promise.all([
    writeFile(join(dir, EVIDENCE_PACK_MANIFEST_PATH), `${JSON.stringify(pack.manifest, null, 2)}\n`, 'utf8'),
    ...Object.entries(pack.files).map(([path, text]) => writeFile(join(dir, path), text, 'utf8')),
  ])
}
