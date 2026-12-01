#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Dependency-light pack-integrity verifier.
 *
 * It answers exactly one question: **has this exported evidence pack been
 * edited since it was signed?** Scope is deliberately narrower than the chain
 * verifier:
 * verify the signed manifest and recompute SHA-256/byte length of every listed
 * member. It does NOT re-derive the hash chain, check anchors or witnesses, or
 * judge routing correctness. Nothing here imports any gateway package —
 * the on-disk pack contract is reproduced with Node built-ins alone.
 *
 * The signed bytes are the pack-manifest contract: UTF-8 text of sorted
 * `path:sha256\n`
 * lines, one per member, with a trailing newline on every line including the
 * last. The signature is base64 Ed25519 over those bytes, verifiable with
 * `crypto.verify(null, payload, publicKey, Buffer.from(signature, 'base64'))`.
 * Metadata (chainId, ledgerId, createdAt) is outside the signature by contract
 * and is reported for orientation only.
 *
 * Fail closed (AP8): an unsigned manifest, a bad signature, an unreadable or
 * wrong key, an unknown version, or any added / removed / mutated member is a
 * named refusal — never a green pass on missing evidence.
 */

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MANIFEST = 'manifest.json'
const VERSION = 1
const SHA256_HEX = /^[0-9a-f]{64}$/

const USAGE = [
  'Usage: aifudogs-verify-pack <pack-dir> --key <spki-pem-path> [--json]',
  '',
  'Verify that an exported evidence pack has not been edited since it was signed.',
  'Answers only the integrity question; it does not re-derive the audit chain.',
  '',
  'Options:',
  '  <pack-dir>        directory with manifest.json plus its member files',
  '  --key <path>      Ed25519 public key (SPKI PEM) trusted for this pack',
  '  --json            emit a single machine-readable result on stdout',
  '  -h, --help        show this help',
].join('\n')

/** Error message from an unknown throw, without leaking a stack trace. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** A verification refusal with a stable machine reason and a human message. */
class VerifyError extends Error {
  /**
   * @param {string} reason - stable machine-readable reason code.
   * @param {string} message - human-readable explanation (names the member).
   * @param {Record<string, unknown>} details - extra JSON fields.
   * @param {number} code - process exit code (2 for usage, 1 otherwise).
   */
  constructor(reason, message, details = {}, code = 1) {
    super(message)
    this.name = 'VerifyError'
    this.reason = reason
    this.details = details
    this.code = code
  }
}

/** Build an INVALID_MANIFEST refusal with a stable reason. */
function invalidManifest(message) {
  return new VerifyError('INVALID_MANIFEST', message)
}

/**
 * Parse the small CLI surface: one positional pack dir, `--key`, `--json`.
 * @param {readonly string[]} argv - arguments after the program name.
 */
function parseArgs(argv) {
  let packDir
  let keyPath
  let json = false
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '--json') {
      json = true
    } else if (arg === '--key') {
      keyPath = argv[++i]
      if (keyPath === undefined) throw new VerifyError('USAGE', '--key requires a PEM path', {}, 2)
    } else if (arg.startsWith('--key=')) {
      keyPath = arg.slice('--key='.length)
    } else if (arg.startsWith('-')) {
      throw new VerifyError('USAGE', `unknown option: ${arg}`, {}, 2)
    } else if (packDir === undefined) {
      packDir = arg
    } else {
      throw new VerifyError('USAGE', `unexpected argument: ${arg}`, {}, 2)
    }
  }

  if (help) return { help: true, json }
  if (packDir === undefined || keyPath === undefined || keyPath.length === 0) {
    throw new VerifyError('USAGE', 'a pack directory and --key <spki-pem-path> are required', {}, 2)
  }
  return { packDir, keyPath, json }
}

/**
 * Load and validate the Ed25519 public key that is trusted for this pack.
 * @param {string} keyPath - path to an SPKI PEM public key.
 */
async function loadPublicKey(keyPath) {
  let pem
  try {
    pem = await readFile(keyPath, 'utf8')
  } catch (error) {
    throw new VerifyError('UNREADABLE_KEY', `cannot read public key ${keyPath}: ${messageOf(error)}`, { key: keyPath })
  }
  let key
  try {
    key = createPublicKey(pem)
  } catch (error) {
    throw new VerifyError('INVALID_KEY', `unreadable Ed25519 public key ${keyPath}: ${messageOf(error)}`, { key: keyPath })
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new VerifyError(
      'INVALID_KEY',
      `public key ${keyPath} is ${key.asymmetricKeyType ?? 'unknown'}, expected ed25519`,
      { key: keyPath },
    )
  }
  return key
}

/**
 * Read and shape-check the manifest before trusting any of its fields.
 * @param {string} packDir - the pack directory.
 */
async function loadManifest(packDir) {
  let text
  try {
    text = await readFile(join(packDir, MANIFEST), 'utf8')
  } catch (error) {
    throw new VerifyError('MANIFEST_MISSING', `cannot read ${MANIFEST} in ${packDir}: ${messageOf(error)}`, {
      manifest: MANIFEST,
    })
  }
  let manifest
  try {
    manifest = JSON.parse(text)
  } catch (error) {
    throw invalidManifest(`${MANIFEST} is not valid JSON: ${messageOf(error)}`)
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw invalidManifest(`${MANIFEST} is not a JSON object`)
  }
  if (manifest.version !== VERSION) {
    throw new VerifyError(
      'UNSUPPORTED_VERSION',
      `unsupported manifest version: ${String(manifest.version)} (expected ${VERSION})`,
    )
  }
  if (manifest.alg !== 'Ed25519') {
    throw invalidManifest(`unsupported signature algorithm: ${String(manifest.alg)}`)
  }
  if (typeof manifest.kid !== 'string' || manifest.kid.length === 0) {
    throw invalidManifest(`${MANIFEST} has no signing key identity (kid)`)
  }
  if (typeof manifest.signature !== 'string' || manifest.signature.length === 0) {
    throw new VerifyError('UNSIGNED_MANIFEST', `${MANIFEST} is unsigned (no signature)`)
  }
  if (!Array.isArray(manifest.members)) {
    throw invalidManifest(`${MANIFEST}.members is not an array`)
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
      throw invalidManifest(`malformed member entry: ${JSON.stringify(member)}`)
    }
    if (member.path === MANIFEST) throw invalidManifest(`${MANIFEST} must not list itself as a member`)
    if (isAbsolute(member.path) || member.path.split(/[\\/]/).includes('..')) {
      throw invalidManifest(`unsafe member path: ${member.path}`)
    }
  }
  const paths = manifest.members.map((member) => member.path)
  if (new Set(paths).size !== paths.length) throw invalidManifest('duplicate member paths in manifest')
  return manifest
}

/**
 * The exact bytes covered by the signature: sorted `path:sha256\n` lines.
 * The comparator matches the manifest's UTF-16 code-unit path order.
 * @param {readonly {path: string, sha256: string}[]} members - manifest members.
 */
export function signingPayload(members) {
  return [...members]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((member) => `${member.path}:${member.sha256}\n`)
    .join('')
}

/**
 * List every file in the pack directory as a relative POSIX-style path.
 * Symlinks fail closed: a pack is plain files, not a way out of the directory.
 * @param {string} root - the pack directory.
 * @param {string} prefix - recursion prefix (relative to `root`).
 */
async function listFiles(root, prefix = '') {
  const files = []
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  for (const entry of entries) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, relative)))
    } else if (entry.isSymbolicLink()) {
      throw new VerifyError('MEMBER_ADDED', `unexpected symbolic link in pack: ${relative}`, { member: relative })
    } else if (entry.isFile()) {
      files.push(relative)
    }
  }
  return files
}

/**
 * Verify one pack: signature first, then exact set equality, then every hash.
 * @param {string} packDir - the pack directory.
 * @param {string} keyPath - SPKI PEM public key path.
 */
async function verifyPack(packDir, keyPath) {
  const publicKey = await loadPublicKey(keyPath)
  const manifest = await loadManifest(packDir)

  // 1. Verify the signature over the reconstructed signed payload.
  let valid = false
  try {
    valid = cryptoVerify(
      null,
      Buffer.from(signingPayload(manifest.members), 'utf8'),
      publicKey,
      Buffer.from(manifest.signature, 'base64'),
    )
  } catch {
    valid = false // malformed base64 is a failed verification, not a crash
  }
  if (!valid) {
    throw new VerifyError('BAD_SIGNATURE', `manifest signature does not verify (kid=${manifest.kid})`, {
      kid: manifest.kid,
    })
  }

  // 2. Exact set equality: no unlisted file, no listed file missing.
  let actualFiles
  try {
    actualFiles = (await listFiles(packDir)).filter((path) => path !== MANIFEST)
  } catch (error) {
    if (error instanceof VerifyError) throw error
    throw new VerifyError('PACK_UNREADABLE', `cannot list pack directory ${packDir}: ${messageOf(error)}`)
  }
  const expectedPaths = new Set(manifest.members.map((member) => member.path))
  const actualSet = new Set(actualFiles)
  for (const path of actualFiles) {
    if (!expectedPaths.has(path)) {
      throw new VerifyError('MEMBER_ADDED', `added member not listed in manifest: ${path}`, { member: path })
    }
  }
  for (const member of manifest.members) {
    if (!actualSet.has(member.path)) {
      throw new VerifyError('MEMBER_MISSING', `member missing from pack: ${member.path}`, { member: member.path })
    }
  }

  // 3. Recompute SHA-256 and UTF-8 byte length of every member.
  for (const member of manifest.members) {
    let bytes
    try {
      bytes = await readFile(join(packDir, member.path))
    } catch (error) {
      throw new VerifyError('MEMBER_UNREADABLE', `cannot read member ${member.path}: ${messageOf(error)}`, {
        member: member.path,
      })
    }
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (hash !== member.sha256) {
      throw new VerifyError(
        'MEMBER_HASH_MISMATCH',
        `member hash mismatch: ${member.path} — expected ${member.sha256}, got ${hash}`,
        { member: member.path, expected: member.sha256, actual: hash },
      )
    }
    if (bytes.length !== member.bytes) {
      throw new VerifyError(
        'MEMBER_BYTES_MISMATCH',
        `member byte length mismatch: ${member.path} — expected ${member.bytes}, got ${bytes.length}`,
        { member: member.path, expectedBytes: member.bytes, actualBytes: bytes.length },
      )
    }
  }
  return manifest
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return
  }
  const manifest = await verifyPack(args.packDir, args.keyPath)
  if (args.json) {
    console.log(
      JSON.stringify({
        ok: true,
        version: manifest.version,
        chainId: manifest.chainId,
        ledgerId: manifest.ledgerId,
        kid: manifest.kid,
        createdAt: manifest.createdAt,
        members: manifest.members.length,
      }),
    )
  } else {
    console.log(
      `verified: ${manifest.members.length} members, chainId ${manifest.chainId}, signed by ${manifest.kid}`,
    )
  }
}

// The CLI runs only when this file is the process entry point. Importing the
// module (e.g. from the golden-vector suite) must have no side effects.
const isDirectRun =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  try {
    await main()
  } catch (error) {
    const failure =
      error instanceof VerifyError
        ? error
        : new VerifyError('UNEXPECTED', messageOf(error))
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify({ ok: false, reason: failure.reason, message: failure.message, ...failure.details }))
    } else {
      console.error(`FAIL: ${failure.message}`)
      if (failure.reason === 'USAGE') console.error(USAGE)
    }
    process.exitCode = failure.code
  }
}
