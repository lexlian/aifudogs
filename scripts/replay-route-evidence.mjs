#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Offline replay of frozen route decisions.
 *
 * An auditor with only three artifacts reproduces the recorded route decisions:
 *
 *   1. the frozen test set (config/frozen-route-test-set.json) and its pinned
 *      SHA-256 (config/frozen-route-test-set.sha256),
 *   2. a signed evidence pack directory, and
 *   3. the public chain verifier (scripts/verify-audit-chain.mjs).
 *
 * This tool starts no gateway, imports no gateway package and needs no vendor
 * credentials: Node builtins only (crypto, child_process, fs, path, url, util).
 *
 * Steps, fail-closed at every one (AP8):
 *   (a) verify the test set bytes against the pinned SHA-256, then validate its
 *       schema and case expectations;
 *   (b) invoke the standalone verifier as a child process and require valid:true
 *       (it re-derives the chain and checks the witnessed checkpoint);
 *   (c) read records.ndjson from the pack, match each frozen case by id/requestId
 *       and compare the recorded servedModel/provider/routeReason, plus the
 *       candidates digest when the frozen case pins one;
 *   (d) report per-case pass/fail and exit non-zero on *any* failure — a bad
 *       case, a missing case, an invalid pack, or a changed test set.
 *
 * What this proves: the recorded decision matches the frozen expectation and
 * the pack carrying it is intact. It does NOT re-run the router and does NOT
 * prove model quality.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const runFile = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const VERIFIER = join(HERE, 'verify-audit-chain.mjs')
const DEFAULT_TEST_SET = resolve(HERE, '..', 'config', 'frozen-route-test-set.json')
const SCHEMA_VERSION = 1
const SHA256_HEX = /^[0-9a-f]{64}$/
const EXPECTED_FIELDS = ['servedModel', 'provider', 'routeReason']

const USAGE = [
  'Usage: aifudogs-replay-route-evidence <pack-dir> [--test-set <path>] [--json]',
  '',
  'Replay a frozen route test set against a signed evidence pack, offline.',
  'No gateway and no credentials needed; the chain verifier is run as a child.',
  '',
  'Options:',
  '  <pack-dir>          directory with manifest.json plus its member files',
  '  --test-set <path>   frozen set (default: config/frozen-route-test-set.json);',
  '                      its pinned hash is read from <path>.sha256',
  '  --json              emit one machine-readable result object on stdout',
  '  -h, --help          show this help',
  '',
  'Exits 0 only when the pack is valid and every frozen case passes.',
].join('\n')

/** A refusal with a stable machine reason and an optional exit code. */
class ReplayError extends Error {
  constructor(reason, message, details = {}, code = 1) {
    super(message)
    this.name = 'ReplayError'
    this.reason = reason
    this.details = details
    this.code = code
  }
}

/** Error text from an unknown throw, without a stack trace. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Parse the tiny CLI surface. */
function parseArgs(argv) {
  let packDir
  let testSet
  let json = false
  let help = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') help = true
    else if (arg === '--json') json = true
    else if (arg === '--test-set') {
      const value = argv[++index]
      if (value === undefined || value.startsWith('-')) {
        throw new ReplayError('USAGE', '--test-set needs a path argument', {}, 2)
      }
      testSet = resolve(process.cwd(), value)
    } else if (arg.startsWith('-')) {
      throw new ReplayError('USAGE', `unknown option: ${arg}`, {}, 2)
    } else if (packDir === undefined) {
      packDir = resolve(process.cwd(), arg)
    } else {
      throw new ReplayError('USAGE', `unexpected argument: ${arg}`, {}, 2)
    }
  }
  if (help) return { help: true, json }
  if (packDir === undefined) throw new ReplayError('USAGE', 'a pack directory is required', {}, 2)
  return { packDir, testSet: testSet ?? DEFAULT_TEST_SET, json }
}

/** SHA-256 over UTF-8 text, lowercase hex. */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** The pinned-hash path for a test-set path (foo.json -> foo.sha256). */
function hashPathOf(testSetPath) {
  return testSetPath.endsWith('.json') ? `${testSetPath.slice(0, -5)}.sha256` : `${testSetPath}.sha256`
}

/**
 * Deterministic JSON, identical to the audit package's canonicalJson: sorted
 * keys, JSON.stringify escaping, no whitespace. Used only to digest the
 * candidate set, so the digest is reproducible by any third party.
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
      if (!Number.isFinite(value)) throw new ReplayError('INVALID_PACK', 'a candidate value is not finite')
      return JSON.stringify(value)
    case 'object':
      break
    default:
      throw new ReplayError('INVALID_PACK', `a candidate has no canonical JSON form (${typeof value})`)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new ReplayError('INVALID_PACK', 'only plain objects and arrays have a canonical JSON form')
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => {
      const child = value[key]
      if (child === undefined) throw new ReplayError('INVALID_PACK', `candidate field ${key} is undefined`)
      return `${JSON.stringify(key)}:${canonicalJson(child)}`
    })
    .join(',')}}`
}

/** SHA-256 over the canonical form of a route candidate set. */
export function candidatesDigest(candidates) {
  return sha256Hex(canonicalJson(candidates))
}

/** Read, hash-pin and shape-check the frozen test set. */
async function loadTestSet(testSetPath) {
  const hashPath = hashPathOf(testSetPath)
  let text
  try {
    text = await readFile(testSetPath, 'utf8')
  } catch (error) {
    throw new ReplayError('TEST_SET_MISSING', `cannot read test set: ${messageOf(error)}`, { path: testSetPath })
  }
  const sha256 = sha256Hex(text)
  let pinnedText
  try {
    pinnedText = await readFile(hashPath, 'utf8')
  } catch (error) {
    throw new ReplayError('PIN_MISSING', `cannot read pinned hash: ${messageOf(error)}`, { path: hashPath })
  }
  const pinned = pinnedText.trim().split(/\s+/)[0]
  if (!SHA256_HEX.test(pinned)) {
    throw new ReplayError('INVALID_PIN', `${hashPath} does not contain a 64-character SHA-256`, { path: hashPath })
  }
  if (sha256 !== pinned) {
    throw new ReplayError(
      'TEST_SET_HASH_MISMATCH',
      `test set changed: expected ${pinned}, computed ${sha256}`,
      { path: testSetPath, sha256, pinned },
    )
  }

  let set
  try {
    set = JSON.parse(text)
  } catch (error) {
    throw new ReplayError('INVALID_TEST_SET', `test set is not valid JSON: ${messageOf(error)}`, { path: testSetPath })
  }
  if (set === null || typeof set !== 'object' || Array.isArray(set)) {
    throw new ReplayError('INVALID_TEST_SET', 'test set must be a JSON object', { path: testSetPath })
  }
  if (set.schemaVersion !== SCHEMA_VERSION) {
    throw new ReplayError(
      'UNSUPPORTED_SCHEMA',
      `unsupported test-set schema version: ${String(set.schemaVersion)}`,
      { expected: SCHEMA_VERSION, actual: set.schemaVersion },
    )
  }
  if (typeof set.frozenAt !== 'string' || set.frozenAt.length === 0) {
    throw new ReplayError('INVALID_TEST_SET', 'test set has no frozenAt timestamp', { path: testSetPath })
  }
  if (!Array.isArray(set.cases) || set.cases.length === 0) {
    throw new ReplayError('INVALID_TEST_SET', 'test set has no cases', { path: testSetPath })
  }
  const ids = new Set()
  for (const [index, testCase] of set.cases.entries()) {
    if (testCase === null || typeof testCase !== 'object' || Array.isArray(testCase)) {
      throw new ReplayError('INVALID_TEST_SET', `case ${index + 1} is not an object`)
    }
    const { id, requestId, expected } = testCase
    if (typeof id !== 'string' || id.length === 0 || typeof requestId !== 'string' || requestId.length === 0) {
      throw new ReplayError('INVALID_TEST_SET', `case ${index + 1} needs a string id and requestId`)
    }
    if (ids.has(id)) throw new ReplayError('INVALID_TEST_SET', `duplicate case id: ${id}`, { id })
    ids.add(id)
    if (expected === null || typeof expected !== 'object' || Array.isArray(expected)) {
      throw new ReplayError('INVALID_TEST_SET', `case ${id} has no expected outcome`, { id })
    }
    for (const field of EXPECTED_FIELDS) {
      if (typeof expected[field] !== 'string' || expected[field].length === 0) {
        throw new ReplayError('INVALID_TEST_SET', `case ${id} needs expected.${field}`, { id, field })
      }
    }
    if (expected.candidatesDigest !== undefined && !SHA256_HEX.test(expected.candidatesDigest)) {
      throw new ReplayError('INVALID_TEST_SET', `case ${id} has a malformed expected.candidatesDigest`, { id })
    }
  }
  return { path: testSetPath, hashPath, sha256, pinned, frozenAt: set.frozenAt, cases: set.cases }
}

/** Run the public standalone verifier and require a valid verdict (step b). */
async function verifyPack(packDir) {
  let stdout = ''
  let stderr = ''
  try {
    const result = await runFile(process.execPath, [VERIFIER, packDir, '--json'], { timeout: 60_000 })
    stdout = result.stdout
  } catch (error) {
    const failure = error
    stdout = failure.stdout ?? ''
    stderr = failure.stderr ?? ''
  }
  let verdict
  try {
    verdict = JSON.parse(stdout)
  } catch {
    throw new ReplayError(
      'INVALID_PACK',
      `the standalone verifier produced no machine-readable verdict${stderr ? `: ${stderr.trim()}` : ''}`,
      { packDir },
    )
  }
  if (verdict === null || typeof verdict !== 'object' || verdict.valid !== true) {
    throw new ReplayError(
      'INVALID_PACK',
      `the evidence pack is invalid${verdict?.reason ? `: ${verdict.reason}` : ''}`,
      {
        packDir,
        ...(verdict?.reason === undefined ? {} : { verifierReason: verdict.reason }),
        ...(verdict?.integrity === undefined ? {} : { verifierIntegrity: verdict.integrity }),
        ...(verdict?.truncation === undefined ? {} : { verifierTruncation: verdict.truncation }),
      },
    )
  }
  return verdict
}

/** Parse records.ndjson and index decision records by requestId (step c). */
async function loadRecords(packDir) {
  let text
  try {
    text = await readFile(join(packDir, 'records.ndjson'), 'utf8')
  } catch (error) {
    throw new ReplayError('RECORDS_MISSING', `cannot read records.ndjson: ${messageOf(error)}`, { packDir })
  }
  const byRequestId = new Map()
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line.length === 0) continue
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      throw new ReplayError('MALFORMED_RECORD', `records.ndjson line ${index + 1} is not valid JSON`, {
        line: index + 1,
      })
    }
    const requestId = record?.event?.requestId
    if (typeof requestId !== 'string' || requestId.length === 0) continue
    const metadata = record.event.metadata
    const isDecision = metadata !== null && typeof metadata === 'object' && typeof metadata.servedModel === 'string'
    if (!isDecision) continue
    if (byRequestId.has(requestId)) {
      throw new ReplayError(
        'AMBIGUOUS_RECORD',
        `more than one decision record carries requestId ${requestId}`,
        { requestId },
      )
    }
    byRequestId.set(requestId, record)
  }
  return byRequestId
}

/** Compare one frozen case against its recorded decision; never throws on a mismatch. */
function compareCase(testCase, record) {
  const expected = testCase.expected
  if (record === undefined) {
    return {
      id: testCase.id,
      requestId: testCase.requestId,
      pass: false,
      expected,
      actual: null,
      failures: [`no decision record found for requestId ${testCase.requestId}`],
    }
  }
  const metadata = record.event.metadata ?? {}
  const actual = {
    servedModel: metadata.servedModel,
    provider: metadata.provider,
    routeReason: metadata.routeReason,
  }
  const failures = []
  for (const field of EXPECTED_FIELDS) {
    if (metadata[field] !== expected[field]) {
      failures.push(`${field}: expected ${JSON.stringify(expected[field])}, recorded ${JSON.stringify(metadata[field] ?? null)}`)
    }
  }
  if (expected.candidatesDigest !== undefined) {
    const recorded = Array.isArray(metadata.candidates) ? candidatesDigest(metadata.candidates) : null
    if (recorded !== expected.candidatesDigest) {
      failures.push(
        `candidatesDigest: expected ${expected.candidatesDigest}, recorded ${recorded ?? '(no candidate set)'}`,
      )
    }
  }
  return { id: testCase.id, requestId: testCase.requestId, pass: failures.length === 0, expected, actual, failures }
}

/** Human-readable report: one line per case, then a summary. */
function printReport(result) {
  const { testSet, pack, cases, summary } = result
  console.log(`test set: ${testSet.path} (sha256 ${testSet.sha256}) — hash verified`)
  console.log(
    `pack: ${pack.dir} — valid (integrity ${pack.integrity}, truncation ${pack.truncation}, ${pack.records ?? 0} records)`,
  )
  for (const entry of cases) {
    const state = entry.pass ? 'PASS' : 'FAIL'
    const detail = entry.pass
      ? `served ${entry.actual.servedModel} via ${entry.actual.provider} (${entry.actual.routeReason})`
      : entry.failures.join('; ')
    console.log(`[${state}] ${entry.id} — ${detail}`)
  }
  console.log(`summary: ${summary.total} case(s), ${summary.passed} passed, ${summary.failed} failed`)
  console.log(`verdict: ${result.ok ? 'PASS' : 'FAIL'}`)
}

/** Print a refusal in the same shape as a successful --json result. */
function printFailure(error, json) {
  const failure = {
    ...error.details,
    ok: false,
    reason: error.reason,
    message: error.message,
  }
  if (json) console.log(JSON.stringify(failure))
  else console.error(`FAIL: ${error.reason}: ${error.message}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    console.log(USAGE)
    return { code: 0 }
  }

  const testSet = await loadTestSet(args.testSet)
  const verdict = await verifyPack(args.packDir)
  const records = await loadRecords(args.packDir)
  const cases = testSet.cases.map((testCase) => compareCase(testCase, records.get(testCase.requestId)))
  const passed = cases.filter((entry) => entry.pass).length
  const failed = cases.length - passed
  const result = {
    ok: failed === 0,
    testSet: {
      path: testSet.path,
      sha256: testSet.sha256,
      pinned: testSet.pinned,
      frozenAt: testSet.frozenAt,
      verified: true,
    },
    pack: {
      dir: args.packDir,
      valid: true,
      integrity: verdict.integrity,
      truncation: verdict.truncation,
      records: verdict.records,
      chainId: verdict.chainId,
      ledgerId: verdict.ledgerId,
      ...(verdict.anchor === undefined || verdict.anchor === null ? {} : { anchor: verdict.anchor }),
    },
    summary: { total: cases.length, passed, failed },
    cases,
  }
  if (args.json) console.log(JSON.stringify(result))
  else printReport(result)
  return { code: result.ok ? 0 : 1 }
}

// The CLI runs only when this file is the process entry point. Importing the
// module (e.g. from the golden-vector suite) must have no side effects.
const wantsJson = process.argv.includes('--json')
const isDirectRun =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  try {
    const outcome = await main()
    process.exitCode = outcome.code
  } catch (error) {
    const failure = error instanceof ReplayError ? error : new ReplayError('UNEXPECTED', messageOf(error))
    printFailure(failure, wantsJson)
    process.exitCode = failure.code
  }
}
