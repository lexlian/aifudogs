#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Standalone independent chain verifier.
 *
 * `aifudogs-verify-pack` answers "was this pack edited since signing?".
 * This tool goes further: given a signed evidence pack it **recomputes the audit
 * chain from the published rules** and returns two separate verdicts —
 * `integrity` (records and their sequence) and `truncation` (whether the tail
 * matches a trusted, witnessed checkpoint). It reads no producer paths, needs
 * no credentials and imports no gateway package: `node:crypto`, `node:fs` and
 * `node:path` only.
 *
 * Published rules reproduced verbatim from the audit package:
 *
 * - manifest signature: UTF-8 text of sorted `path:sha256\n` lines, one per
 *   member, trailing newline on every line; Ed25519 over those bytes.
 * - canonical JSON: object keys sorted by UTF-16 code unit, `JSON.stringify`
 *   string escaping, no whitespace (audit/src/canonical.ts).
 * - record hash: `sha256(prevHex + canonicalJson({seq, at, mode, event}))`,
 *   GENESIS = 64 zero characters (audit/src/chain.ts). `seq` is gap-free from 1
 *   and each `prevHash` names the preceding record's hash.
 * - checkpoint signature: Ed25519 over `canonicalJson` of version, chainId,
 *   ledgerId, genesis, seq, hash, at, records and the optional alg/kid/prev —
 *   never the `signature` field itself (audit/src/checkpoint.ts).
 *
 * Pack member contract (the manifest lists and hashes all four):
 *
 * - `records.ndjson` — one audit record per line, in ledger order.
 * - `checkpoints.jsonl` — one published checkpoint per line, oldest first.
 * - `witness.jsonl` — the verifier's separate copy of those checkpoints; a
 *   checkpoint is an anchor only if its signature verifies with a key from
 *   `keys.json` AND its canonical form appears here.
 * - `keys.json` — `{ "keys": [{ "kid": "audit-1", "publicKey": "<SPKI PEM>" }] }`.
 *   It is the only key source: it supplies both the manifest signer's key and
 *   the checkpoint signers' keys. An unknown `kid` is always a refusal.
 *
 * Fail closed (AP8): no witnessed anchor means `truncation: 'unknown'` and
 * never a green pass; a short chain against a trusted head is 'detected'; a
 * bad signature, unknown key, malformed member or broken checkpoint linkage is
 * a named, machine-readable refusal. Only counts and hashes are printed —
 * record payloads are never echoed.
 */

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MANIFEST = 'manifest.json'
const RECORDS = 'records.ndjson'
const CHECKPOINTS = 'checkpoints.jsonl'
const WITNESS = 'witness.jsonl'
const KEYS = 'keys.json'
const VERSION = 1
const GENESIS = '0'.repeat(64)
const SHA256_HEX = /^[0-9a-f]{64}$/
/** The record modes the canonical `parseRecord` accepts (audit/src/mode.ts). */
const AUDIT_MODES = new Set(['metadata_only', 'full_payload'])

const USAGE = [
  'Usage: aifudogs-verify-chain <pack-dir> [--json]',
  '',
  'Independently re-derive the audit chain from a signed evidence pack and',
  'report integrity and truncation separately. Exits 0 only when valid:true.',
  'Public keys come from the pack\'s keys.json; no gateway or credentials needed.',
  '',
  'Options:',
  '  <pack-dir>   directory with manifest.json plus its member files',
  '  --json       emit one machine-readable result object on stdout',
  '  -h, --help   show this help',
].join('\n')

/** Error text from an unknown throw, without a stack trace. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** A refusal with a stable machine reason and an optional exit code. */
class VerifyError extends Error {
  constructor(reason, message, details = {}, code = 1) {
    super(message)
    this.name = 'VerifyError'
    this.reason = reason
    this.details = details
    this.code = code
  }
}

/** Parse the tiny CLI surface: one positional pack dir and `--json`. */
function parseArgs(argv) {
  let packDir
  let json = false
  let help = false
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') help = true
    else if (arg === '--json') json = true
    else if (arg.startsWith('-')) throw new VerifyError('USAGE', `unknown option: ${arg}`, {}, 2)
    else if (packDir === undefined) packDir = arg
    else throw new VerifyError('USAGE', `unexpected argument: ${arg}`, {}, 2)
  }
  if (help) return { help: true, json }
  if (packDir === undefined) throw new VerifyError('USAGE', 'a pack directory is required', {}, 2)
  return { packDir, json }
}

/**
 * Deterministic JSON: sorted keys, JSON.stringify escaping, no whitespace.
 * Exported only so the golden-vector suite can pin these bytes as an accepted
 * copy; the module still imports no gateway package.
 */
export function canonicalJson(value) {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value)
    case 'boolean':
      return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new VerifyError('INVALID_VALUE', `${String(value)} has no canonical JSON form`)
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new VerifyError('INVALID_VALUE', `${typeof value} has no canonical JSON form`)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new VerifyError('INVALID_VALUE', 'only plain objects and arrays have a canonical JSON form')
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`
}

/** SHA-256 over UTF-8 text or bytes, lowercase hex. */
export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/** The exact bytes covered by the manifest signature (the wire contract). */
export function signingPayload(members) {
  return [...members]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((member) => `${member.path}:${member.sha256}\n`)
    .join('')
}

/** Ed25519 verification over a canonical payload; malformed input is a false. */
function verifySignature(payload, signature, key) {
  if (typeof signature !== 'string' || signature.length === 0) return false
  try {
    return cryptoVerify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64'))
  } catch {
    return false
  }
}

/** List every plain file in the pack as a relative POSIX-style path. */
async function listFiles(root, prefix = '') {
  const files = []
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await listFiles(root, relative)))
    else if (entry.isSymbolicLink()) {
      throw new VerifyError('MEMBER_ADDED', `unexpected symbolic link in pack: ${relative}`, { member: relative })
    } else if (entry.isFile()) files.push(relative)
  }
  return files
}

/** Read and shape-check manifest.json before trusting any of its fields. */
async function loadManifest(packDir) {
  let text
  try {
    text = await readFile(join(packDir, MANIFEST), 'utf8')
  } catch (error) {
    throw new VerifyError('MANIFEST_MISSING', `cannot read ${MANIFEST}: ${messageOf(error)}`, { member: MANIFEST })
  }
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch (error) {
    throw new VerifyError('INVALID_MANIFEST', `${MANIFEST} is not valid JSON: ${messageOf(error)}`)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new VerifyError('INVALID_MANIFEST', `${MANIFEST} is not a JSON object`)
  }
  if (manifest.version !== VERSION) {
    throw new VerifyError('UNSUPPORTED_VERSION', `unsupported manifest version: ${String(manifest.version)}`, {
      expected: VERSION,
      actual: manifest.version,
    })
  }
  if (manifest.alg !== 'Ed25519') {
    throw new VerifyError('INVALID_MANIFEST', `unsupported signature algorithm: ${String(manifest.alg)}`)
  }
  if (typeof manifest.kid !== 'string' || manifest.kid.length === 0) {
    throw new VerifyError('INVALID_MANIFEST', `${MANIFEST} has no signing key identity (kid)`)
  }
  if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
    throw new VerifyError('UNSIGNED_MANIFEST', `${MANIFEST} is unsigned (no signature)`, { kid: manifest.kid })
  }
  if (!Array.isArray(manifest.members)) {
    throw new VerifyError('INVALID_MANIFEST', `${MANIFEST}.members is not an array`)
  }
  for (const member of manifest.members) {
    if (
      member === null ||
      typeof member !== 'object' ||
      typeof member.path !== 'string' ||
      member.path.length === 0 ||
      typeof member.sha256 !== 'string' ||
      !SHA256_HEX.test(member.sha256) ||
      !Number.isSafeInteger(member.bytes) ||
      member.bytes < 0
    ) {
      throw new VerifyError('INVALID_MANIFEST', 'malformed member entry in manifest')
    }
    if (member.path === MANIFEST) throw new VerifyError('INVALID_MANIFEST', `${MANIFEST} must not list itself`)
    if (isAbsolute(member.path) || member.path.split(/[\\/]/).includes('..')) {
      throw new VerifyError('INVALID_MANIFEST', `unsafe member path: ${member.path}`, { member: member.path })
    }
  }
  const paths = manifest.members.map((member) => member.path)
  if (new Set(paths).size !== paths.length) {
    throw new VerifyError('INVALID_MANIFEST', 'duplicate member paths in manifest')
  }
  return manifest
}

/** Load the only trusted key source: the pack's keys.json. */
function loadKeys(text) {
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new VerifyError('INVALID_KEYS', `keys.json is not valid JSON: ${messageOf(error)}`, { member: KEYS })
  }
  if (raw === null || typeof raw !== 'object') {
    throw new VerifyError('INVALID_KEYS', 'keys.json is not a JSON object', { member: KEYS })
  }
  let entries
  if (Array.isArray(raw)) entries = raw
  else if (Array.isArray(raw.keys)) entries = raw.keys
  else if (Array.isArray(raw.publicKeys)) entries = raw.publicKeys
  else {
    // Also accept the natural map form: { "<kid>": "<SPKI PEM>" }.
    entries = Object.entries(raw).map(([kid, value]) => ({ kid, ...(typeof value === 'string' ? { publicKey: value } : value) }))
  }
  if (!Array.isArray(entries)) throw new VerifyError('INVALID_KEYS', 'keys.json has no key list', { member: KEYS })

  const keys = new Map()
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || typeof entry.kid !== 'string' || entry.kid.length === 0) {
      throw new VerifyError('INVALID_KEYS', 'a keys.json entry has no kid', { member: KEYS })
    }
    const pem = entry.publicKey ?? entry.publicKeyPem ?? entry.pem
    if (typeof pem !== 'string' || pem.length === 0) {
      throw new VerifyError('INVALID_KEYS', `key ${entry.kid} has no public key PEM`, { member: KEYS, kid: entry.kid })
    }
    if (keys.has(entry.kid)) {
      throw new VerifyError('INVALID_KEYS', `duplicate key id ${entry.kid}`, { member: KEYS, kid: entry.kid })
    }
    let key
    try {
      key = createPublicKey(pem)
    } catch (error) {
      throw new VerifyError('INVALID_KEYS', `key ${entry.kid} is unreadable: ${messageOf(error)}`, {
        member: KEYS,
        kid: entry.kid,
      })
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new VerifyError('INVALID_KEYS', `key ${entry.kid} is ${key.asymmetricKeyType ?? 'unknown'}, expected ed25519`, {
        member: KEYS,
        kid: entry.kid,
      })
    }
    keys.set(entry.kid, key)
  }
  if (keys.size === 0) throw new VerifyError('INVALID_KEYS', 'keys.json contains no keys', { member: KEYS })
  return keys
}

/** Parse NDJSON into objects; blank lines are skipped, bad lines are refused. */
function parseNdjson(text, member) {
  const values = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line.length === 0) continue
    let value
    try {
      value = JSON.parse(line)
    } catch (error) {
      throw new VerifyError('MALFORMED_MEMBER', `${member} line ${index + 1} is not valid JSON: ${messageOf(error)}`, {
        member,
        line: index + 1,
      })
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new VerifyError('MALFORMED_MEMBER', `${member} line ${index + 1} is not an object`, { member, line: index + 1 })
    }
    values.push(value)
  }
  return values
}

/** Require a positive safe integer. */
function requireSeq(value, field, member, line) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: ${field} must be a positive integer`, {
      member,
      line,
      field,
    })
  }
  return value
}

/** Require a 64-character lowercase hex hash. */
function requireHash(value, field, member, line) {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: ${field} must be 64 lowercase hex characters`, {
      member,
      line,
      field,
    })
  }
  return value
}

/** Shape-check one audit record before hashing it. */
function parseRecord(value, line) {
  const seq = requireSeq(value.seq, 'seq', RECORDS, line)
  if (typeof value.at !== 'string' || value.at.length === 0) {
    throw new VerifyError('MALFORMED_MEMBER', `${RECORDS} line ${line}: at must be a string`, { member: RECORDS, line })
  }
  if (!AUDIT_MODES.has(value.mode)) {
    throw new VerifyError('MALFORMED_MEMBER', `${RECORDS} line ${line}: mode must be metadata_only or full_payload`, { member: RECORDS, line })
  }
  if (value.event === null || typeof value.event !== 'object' || Array.isArray(value.event)) {
    throw new VerifyError('MALFORMED_MEMBER', `${RECORDS} line ${line}: event must be an object`, { member: RECORDS, line })
  }
  return {
    seq,
    at: value.at,
    mode: value.mode,
    event: value.event,
    prevHash: requireHash(value.prevHash, 'prevHash', RECORDS, line),
    hash: requireHash(value.hash, 'hash', RECORDS, line),
  }
}

/** Shape-check one checkpoint; the signature stays outside the payload. */
function parseCheckpoint(value, member, line) {
  if (value.version !== VERSION) {
    throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: unsupported checkpoint version`, { member, line })
  }
  if (typeof value.chainId !== 'string' || value.chainId.length === 0 ||
      typeof value.ledgerId !== 'string' || value.ledgerId.length === 0 ||
      typeof value.at !== 'string' || value.at.length === 0) {
    throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: checkpoint identity is incomplete`, { member, line })
  }
  const seq = requireSeq(value.seq, 'seq', member, line)
  const records = requireSeq(value.records, 'records', member, line)
  if (records !== seq) {
    throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: checkpoint records must equal seq`, { member, line })
  }
  const checkpoint = {
    version: VERSION,
    chainId: value.chainId,
    ledgerId: value.ledgerId,
    genesis: requireHash(value.genesis, 'genesis', member, line),
    seq,
    hash: requireHash(value.hash, 'hash', member, line),
    at: value.at,
    records,
  }
  if (value.signature !== undefined) {
    if (typeof value.signature !== 'string' || value.signature.length === 0 ||
        value.alg !== 'Ed25519' || typeof value.kid !== 'string' || value.kid.length === 0) {
      throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: signed checkpoint needs alg, kid and signature`, {
        member,
        line,
      })
    }
    checkpoint.alg = value.alg
    checkpoint.kid = value.kid
    checkpoint.signature = value.signature
  }
  if (value.prev !== undefined) {
    if (value.prev === null || typeof value.prev !== 'object' || Array.isArray(value.prev)) {
      throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: prev must be an object`, { member, line })
    }
    const prevSeq = requireSeq(value.prev.seq, 'prev.seq', member, line)
    if (prevSeq >= seq) {
      throw new VerifyError('MALFORMED_MEMBER', `${member} line ${line}: prev.seq must be lower than seq`, { member, line })
    }
    checkpoint.prev = { seq: prevSeq, hash: requireHash(value.prev.hash, 'prev.hash', member, line) }
  }
  return checkpoint
}

/** The exact canonical payload a checkpoint signature covers. */
export function checkpointPayload(checkpoint) {
  return canonicalJson({
    version: checkpoint.version,
    chainId: checkpoint.chainId,
    ledgerId: checkpoint.ledgerId,
    genesis: checkpoint.genesis,
    seq: checkpoint.seq,
    hash: checkpoint.hash,
    at: checkpoint.at,
    records: checkpoint.records,
    ...(checkpoint.alg === undefined ? {} : { alg: checkpoint.alg }),
    ...(checkpoint.kid === undefined ? {} : { kid: checkpoint.kid }),
    ...(checkpoint.prev === undefined ? {} : { prev: { seq: checkpoint.prev.seq, hash: checkpoint.prev.hash } }),
  })
}

/** Re-derive every record hash: sequence, prev linkage and hash equality. */
function verifyRecordChain(records) {
  let prev = GENESIS
  let checked = 0
  let reason
  let brokenAt
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index]
    const payload = canonicalJson({ seq: record.seq, at: record.at, mode: record.mode, event: record.event })
    const recomputed = sha256Hex(`${prev}${payload}`)
    const failure =
      record.seq !== index + 1
        ? 'RECORD_SEQUENCE'
        : record.prevHash !== prev
          ? 'RECORD_PREV_HASH'
          : recomputed !== record.hash
            ? 'RECORD_HASH'
            : undefined
    if (failure !== undefined) {
      reason = failure
      brokenAt = record.seq
      break
    }
    prev = record.hash
    checked += 1
  }
  return {
    checked,
    head: checked === 0 ? null : { seq: checked, hash: prev },
    lastSeq: records.length === 0 ? 0 : records[records.length - 1].seq,
    integrity: reason === undefined ? 'verified' : 'broken',
    reason,
    brokenAt,
  }
}

/** Verify the anchor log's prev linkage, rollbacks and identity (oldest first). */
function verifyCheckpointLog(checkpoints, chainId, ledgerId) {
  let previous
  for (const checkpoint of checkpoints) {
    if (checkpoint.chainId !== chainId || checkpoint.ledgerId !== ledgerId) return 'CHECKPOINT_IDENTITY'
    if (checkpoint.genesis !== GENESIS) return 'CHECKPOINT_IDENTITY'
    if (previous !== undefined) {
      if (checkpoint.seq <= previous.seq) return 'CHECKPOINT_ROLLBACK'
      if (checkpoint.prev === undefined || checkpoint.prev.seq !== previous.seq || checkpoint.prev.hash !== previous.hash) {
        return 'CHECKPOINT_LINK'
      }
    }
    previous = checkpoint
  }
  return undefined
}

/** Verify a whole pack, returning one machine-readable verdict. */
async function verifyChain(packDir) {
  // 1. The manifest is verified first: signature, then exact member set/hashes.
  const manifest = await loadManifest(packDir)
  let keysText
  try {
    keysText = await readFile(join(packDir, KEYS), 'utf8')
  } catch (error) {
    throw new VerifyError('MEMBER_MISSING', `cannot read ${KEYS}: ${messageOf(error)}`, { member: KEYS })
  }
  const keys = loadKeys(keysText)
  const manifestKey = keys.get(manifest.kid)
  if (manifestKey === undefined) {
    throw new VerifyError('UNKNOWN_KID', `manifest names unknown key ${manifest.kid}`, { kid: manifest.kid })
  }
  if (!verifySignature(signingPayload(manifest.members), manifest.signature, manifestKey)) {
    throw new VerifyError('BAD_SIGNATURE', `manifest signature does not verify (kid=${manifest.kid})`, { kid: manifest.kid })
  }

  let actualFiles
  try {
    actualFiles = (await listFiles(packDir)).filter((path) => path !== MANIFEST)
  } catch (error) {
    if (error instanceof VerifyError) throw error
    throw new VerifyError('PACK_UNREADABLE', `cannot list pack directory: ${messageOf(error)}`)
  }
  const expectedPaths = new Set(manifest.members.map((member) => member.path))
  for (const path of actualFiles) {
    if (!expectedPaths.has(path)) throw new VerifyError('MEMBER_ADDED', `added member: ${path}`, { member: path })
  }
  const contents = new Map()
  for (const member of manifest.members) {
    if (!actualFiles.includes(member.path)) {
      throw new VerifyError('MEMBER_MISSING', `member missing from pack: ${member.path}`, { member: member.path })
    }
    let bytes
    try {
      bytes = await readFile(join(packDir, member.path))
    } catch (error) {
      throw new VerifyError('MEMBER_UNREADABLE', `cannot read member ${member.path}: ${messageOf(error)}`, {
        member: member.path,
      })
    }
    if (sha256Hex(bytes) !== member.sha256) {
      throw new VerifyError('MEMBER_HASH_MISMATCH', `member hash mismatch: ${member.path}`, { member: member.path })
    }
    if (bytes.length !== member.bytes) {
      throw new VerifyError('MEMBER_BYTES_MISMATCH', `member byte length mismatch: ${member.path}`, { member: member.path })
    }
    contents.set(member.path, bytes.toString('utf8'))
  }
  for (const required of [RECORDS, CHECKPOINTS, WITNESS, KEYS]) {
    if (!contents.has(required)) throw new VerifyError('MEMBER_MISSING', `pack has no ${required}`, { member: required })
  }

  // 2. Re-derive the record chain from the published hash rule.
  const records = parseNdjson(contents.get(RECORDS), RECORDS).map((value, index) => parseRecord(value, index + 1))
  const walk = verifyRecordChain(records)
  let integrity = walk.integrity
  let reason = walk.reason

  // 3. Verify checkpoint signatures and the anchor log's prev linkage.
  const checkpoints = parseNdjson(contents.get(CHECKPOINTS), CHECKPOINTS).map((value, index) =>
    parseCheckpoint(value, CHECKPOINTS, index + 1),
  )
  const witness = parseNdjson(contents.get(WITNESS), WITNESS).map((value, index) =>
    parseCheckpoint(value, WITNESS, index + 1),
  )
  const witnessSet = new Set(witness.map(canonicalJson))
  let signaturesVerified = 0
  for (const checkpoint of checkpoints) {
    if (checkpoint.signature === undefined) continue
    const key = keys.get(checkpoint.kid)
    if (key === undefined) {
      throw new VerifyError('UNKNOWN_KID', `checkpoint ${checkpoint.chainId}@${checkpoint.seq} names unknown key ${checkpoint.kid}`, {
        kid: checkpoint.kid,
        seq: checkpoint.seq,
      })
    }
    if (!verifySignature(checkpointPayload(checkpoint), checkpoint.signature, key)) {
      throw new VerifyError(
        'CHECKPOINT_SIGNATURE',
        `checkpoint ${checkpoint.chainId}@${checkpoint.seq} has an invalid signature for ${checkpoint.kid}`,
        { kid: checkpoint.kid, seq: checkpoint.seq },
      )
    }
    signaturesVerified += 1
  }
  const linkReason = verifyCheckpointLog(checkpoints, manifest.chainId, manifest.ledgerId)
  if (linkReason !== undefined) throw new VerifyError(linkReason, `the checkpoint log is unusable: ${linkReason}`)

  // 4. The witness copy is the trust root: a signed checkpoint that is not
  //    present there is not an anchor, and that fact is reported explicitly.
  const witnessMissing = checkpoints
    .filter((checkpoint) => !witnessSet.has(canonicalJson(checkpoint)))
    .map((checkpoint) => ({ seq: checkpoint.seq, hash: checkpoint.hash }))
  const anchors = checkpoints.filter(
    (checkpoint) => checkpoint.signature !== undefined && witnessSet.has(canonicalJson(checkpoint)),
  )
  const anchor = anchors.length === 0 ? null : anchors[anchors.length - 1]

  // 5. Two separate verdicts. Truncation is the raw ledger tail versus the
  //    trusted head; a broken middle record does not masquerade as truncation.
  let truncation = 'unknown'
  if (anchor === null) {
    reason = reason ?? (checkpoints.length === 0 ? 'NO_ANCHOR' : 'WITNESS_MISSING')
  } else if (walk.lastSeq < anchor.seq) {
    truncation = 'detected'
    reason = reason ?? 'TAIL_TRUNCATED'
  } else {
    const atAnchor = records.find((record) => record.seq === anchor.seq)
    if (atAnchor === undefined || atAnchor.hash !== anchor.hash) {
      if (integrity === 'verified') {
        integrity = 'broken'
        reason = 'CHECKPOINT_MISMATCH'
      }
    } else {
      truncation = 'none'
    }
  }

  // No anchor is never a green pass, even when the chain itself is intact.
  const valid = integrity === 'verified' && truncation === 'none'
  const verdict = {
    valid,
    ok: valid,
    integrity,
    truncation,
    chainId: manifest.chainId,
    ledgerId: manifest.ledgerId,
    manifestKid: manifest.kid,
    manifestMembers: manifest.members.length,
    records: records.length,
    checked: walk.checked,
    head: walk.head,
    checkpoints: checkpoints.length,
    signaturesVerified,
    witnesses: witness.length,
    witnessMissing,
    anchor: anchor === null ? null : { seq: anchor.seq, hash: anchor.hash, kid: anchor.kid, at: anchor.at },
  }
  if (!valid) verdict.reason = reason
  if (walk.brokenAt !== undefined) verdict.brokenAt = walk.brokenAt
  if (witnessMissing.length > 0 && anchor !== null) {
    verdict.warning = `${witnessMissing.length} checkpoint(s) are absent from witness.jsonl and were not used as anchors`
  }
  return verdict
}

/** A refusal shaped like a verdict, so --json is always machine-readable. */
function refusal(error) {
  return {
    valid: false,
    ok: false,
    integrity: 'unknown',
    truncation: 'unknown',
    checked: 0,
    head: null,
    reason: error.reason,
    message: error.message,
    ...error.details,
  }
}

/** Print counts and hashes — never a record payload. */
function printVerdict(verdict) {
  if (verdict.head !== undefined && verdict.head !== null) {
    console.log(`head: ${verdict.head.seq}:${verdict.head.hash}`)
  }
  if (verdict.anchor !== undefined && verdict.anchor !== null) {
    console.log(`anchor: ${verdict.anchor.seq}:${verdict.anchor.hash} (${verdict.anchor.kid ?? 'unsigned'})`)
  }
  if (verdict.records !== undefined) {
    console.log(
      `records: ${verdict.records} total, ${verdict.checked} checked; checkpoints: ${verdict.checkpoints ?? 0} ` +
        `(${verdict.signaturesVerified ?? 0} signatures verified, ${verdict.witnesses ?? 0} witnessed)`,
    )
  }
  if (verdict.reason !== undefined) console.log(`reason: ${verdict.reason}`)
  if (verdict.warning !== undefined) console.log(`warning: ${verdict.warning}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return { code: 0 }
  }
  const verdict = await verifyChain(args.packDir)
  if (args.json) {
    console.log(JSON.stringify(verdict))
  } else {
    console.log(
      `${verdict.valid ? 'verified' : 'FAIL'}: chain ${verdict.chainId} (${verdict.ledgerId}) — ` +
        `integrity ${verdict.integrity}, truncation ${verdict.truncation}`,
    )
    printVerdict(verdict)
  }
  return { code: verdict.valid ? 0 : 1 }
}

// The CLI runs only when this file is the process entry point. Importing the
// module (e.g. from the golden-vector suite) must have no side effects.
const isDirectRun =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  try {
    const outcome = await main()
    process.exitCode = outcome.code
  } catch (error) {
    const failure = error instanceof VerifyError ? error : new VerifyError('UNEXPECTED', messageOf(error))
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(refusal(failure)))
    } else {
      console.error(`FAIL: ${failure.reason}: ${failure.message}`)
      if (failure.reason === 'USAGE') console.error(USAGE)
    }
    process.exitCode = failure.code
  }
}
