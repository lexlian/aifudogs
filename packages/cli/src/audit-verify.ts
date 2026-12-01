// SPDX-License-Identifier: Apache-2.0
/**
 * `aifudogs audit verify <pack>` and `aifudogs audit status`.
 *
 * `verify` is a **labelled self-check wrapper** over the dependency-light
 * standalone verifier (`scripts/verify-audit-chain.mjs`). It spawns that script
 * with Node and passes its verdict through; it deliberately contains no
 * verification logic of its own. The independent artifact is
 * `aifudogs-verify-chain` / `aifudogs-verify-pack` — this command never claims
 * to be it. The label is carried in both the human and the `--json` output so
 * a machine consumer cannot mistake a self-check for an external verdict.
 *
 * `status` reads the running data plane's `/admin/api/status` aggregate, which
 * carries the audit publisher's live counters (`chainId`, `ledgerId`, `head`,
 * `unanchored`, `lastUndurableHead`, the anchor count and the deferred writer's
 * backlog). An unreachable listener is a named refusal, never a fabricated
 * zero; nothing here verifies the chain — that is `audit verify`.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AUDIT_STATUS_USAGE,
  AUDIT_VERIFY_USAGE,
} from './args.ts'
import type { AuditCommand, AuditStatusCommand, AuditVerifyCommand } from './args.ts'
import { printJson } from './output.ts'
import { isRecord } from './record.ts'
import { AdminApiError, createAdminClient } from './admin-client.ts'

/** The exact label the operator and any downstream consumer must see. */
export const SELF_CHECK_LABEL = 'self-check, not independent evidence'

/** The artifact that actually provides an independent verdict. */
export const INDEPENDENT_VERIFIER = 'aifudogs-verify-chain / aifudogs-verify-pack'

/** The script spawned for the verdict; keys come from the pack's keys.json. */
const VERIFIER_SCRIPT = 'verify-audit-chain.mjs'

/** A stable refusal shape shared by both subcommands in `--json` mode. */
interface Refusal {
  readonly ok: false
  readonly error: {
    readonly stage: string
    readonly cause: string
    readonly expected: string
    readonly received: string
    readonly next: string
  }
}

/** Print a named refusal in the active output mode and return exit code 1. */
function refuse(command: { readonly json: boolean }, error: Refusal['error']): number {
  if (command.json) printJson({ ok: false, error } satisfies Refusal)
  else {
    console.error(`aifudogs audit: ${error.cause}`)
    console.error(`  expected: ${error.expected}`)
    console.error(`  received: ${error.received}`)
    console.error(`  next: ${error.next}`)
  }
  return 1
}

/**
 * Resolve the standalone verifier from this module's location, walking up to
 * the checkout root. This works from the TypeScript sources under vitest, the
 * compiled `lib/` the bin shim loads, and a standalone bundle that still sits
 * inside the checkout. Outside a checkout the script is absent and `verify`
 * fails closed with a named diagnostic.
 */
function verifierScript(): string | undefined {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(directory, 'scripts', VERIFIER_SCRIPT)
    if (existsSync(candidate)) return candidate
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

interface SpawnResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/** Spawn the verifier and capture both streams plus its exit code. */
function spawnVerifier(args: readonly string[]): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

/** Run the labelled self-check wrapper over the standalone chain verifier. */
async function runAuditVerify(command: AuditVerifyCommand): Promise<number> {
  if (command.path === undefined || command.path.length === 0) {
    return refuse(command, {
      stage: 'audit-verify',
      cause: 'a pack directory is required',
      expected: 'an exported evidence pack directory',
      received: 'no pack path',
      next: AUDIT_VERIFY_USAGE,
    })
  }
  const script = verifierScript()
  if (script === undefined) {
    return refuse(command, {
      stage: 'audit-verify',
      cause: 'the standalone verifier script is missing from this installation',
      expected: `scripts/${VERIFIER_SCRIPT} in the aifudogs checkout`,
      received: 'not found',
      next: `run ${INDEPENDENT_VERIFIER} from a full checkout, or reinstall aifudogs`,
    })
  }

  let result: SpawnResult
  try {
    result = await spawnVerifier([script, command.path, ...(command.json ? ['--json'] : [])])
  } catch (error) {
    return refuse(command, {
      stage: 'audit-verify',
      cause: 'the standalone verifier could not be started',
      expected: 'a runnable Node verifier process',
      received: error instanceof Error ? error.message : String(error),
      next: `run ${INDEPENDENT_VERIFIER} directly`,
    })
  }

  if (command.json) {
    let verdict: unknown
    try {
      verdict = JSON.parse(result.stdout) as unknown
    } catch {
      return refuse(command, {
        stage: 'audit-verify',
        cause: 'the standalone verifier did not return machine-readable JSON',
        expected: 'one JSON verdict object on stdout',
        received: result.stdout.slice(0, 200) || result.stderr.slice(0, 200) || 'no output',
        next: `run ${INDEPENDENT_VERIFIER} directly to inspect the failure`,
      })
    }
    // Pass the script's verdict through unchanged; add only the provenance
    // label, which the standalone tool has no reason to carry.
    printJson({ ...(verdict as object), label: SELF_CHECK_LABEL, independentVerifier: INDEPENDENT_VERIFIER })
  } else {
    console.log(`aifudogs audit verify — ${SELF_CHECK_LABEL}`)
    if (result.stdout.trim().length > 0) console.log(result.stdout.trimEnd())
    if (result.stderr.trim().length > 0) console.error(result.stderr.trimEnd())
    console.log(`independent verdict: ${INDEPENDENT_VERIFIER}`)
  }
  return result.code === 0 ? 0 : 1
}

/** A value out of an untrusted JSON object, or `undefined`. */
function field(source: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined
}

/** A chain head as the status route reports it: `{ seq, hash }`. */
function headOf(value: unknown): { readonly seq: number; readonly hash: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const seq = field(value as Record<string, unknown>, 'seq')
  const hash = field(value as Record<string, unknown>, 'hash')
  if (typeof seq !== 'number' || typeof hash !== 'string') return undefined
  return { seq, hash }
}

/** `null`, `undefined` and non-numeric counters render as `unknown`, never as 0. */
function countOf(value: unknown): string {
  return typeof value === 'number' ? String(value) : 'unknown'
}

/** One human `label: value` line. */
function line(label: string, value: string): string {
  return `  ${label.padEnd(20)}${value}`
}

/**
 * Report the audit publisher's live state from a running data plane.
 *
 * The route is the data plane's own aggregate, so the numbers are the ones the
 * process is using rather than a re-derivation from the ledger. Builds that
 * predate the publisher fields report no `unanchored`, which is displayed as
 * `unknown` — not `0`.
 * @param command - the `status` flags.
 * @returns 0 when the listener answered, 1 with a named refusal otherwise.
 */
async function runAuditStatus(command: AuditStatusCommand): Promise<number> {
  const { dataPlaneConnectionOf, loadConfig, consoleCredentialsOf } = await import('./config.ts')
  let loaded: ReturnType<typeof loadConfig>
  try {
    loaded = loadConfig(command.config)
  } catch (error) {
    return refuse(command, {
      stage: 'audit-status',
      cause: 'the deployment config could not be read',
      expected: 'a readable gateway.config.yaml, or the defaults',
      received: error instanceof Error ? error.message : String(error),
      next: AUDIT_STATUS_USAGE,
    })
  }
  const config = loaded.config
  if (config.port === 0) {
    return refuse(command, {
      stage: 'audit-status',
      cause: 'the config binds an ephemeral port, so there is no fixed status address',
      expected: 'a data-plane listener with an explicit port',
      received: 'port: 0',
      next: 'run `aifudogs serve --port N` and set the same port in the config, then retry',
    })
  }
  const base = dataPlaneConnectionOf(config).url
  const key = consoleCredentialsOf(config).key
  const client = createAdminClient({ baseUrl: `${base}/admin/api`, token: key, timeoutMs: 5_000 })
  let body: Record<string, unknown>
  try {
    body = await client.call<Record<string, unknown>>('GET', '/status')
  } catch (error) {
    if (error instanceof AdminApiError) {
      if (error.status === 401 || error.status === 403) {
        return refuse(command, {
          stage: 'audit-status',
          cause: `the data plane at ${base} refused the console credential`,
          expected: 'the console key of the running deployment',
          received: `HTTP ${error.status}`,
          next: 'set consoleKey in the config or AIFUDOGS_ADMIN_KEY to the running gateway key',
        })
      }
      return refuse(command, {
        stage: 'audit-status',
        cause: `the data plane at ${base} did not return a status snapshot`,
        expected: 'HTTP 200 with the audit section',
        received: `HTTP ${error.status}`,
        next: 'check `aifudogs doctor` for the listener and readiness state',
      })
    }
    if (error instanceof SyntaxError) {
      return refuse(command, {
        stage: 'audit-status',
        cause: 'the status route did not return JSON',
        expected: 'one JSON snapshot object',
        received: error.message,
        next: 'check that the listener at that address is this gateway, not a proxy',
      })
    }
    return refuse(command, {
      stage: 'audit-status',
      cause: `the data plane at ${base} is unreachable`,
      expected: 'a running `aifudogs serve` with /admin/api/status available',
      received: error instanceof Error ? error.message : String(error),
      next: `start the gateway, or point --config at the deployment that is running; ${AUDIT_STATUS_USAGE}`,
    })
  }
  const audit = field(body, 'audit')
  if (typeof audit !== 'object' || audit === null) {
    return refuse(command, {
      stage: 'audit-status',
      cause: 'the status snapshot has no audit section',
      expected: 'an `audit` object with the publisher counters',
      received: 'no `audit` field',
      next: 'this build does not report audit state; upgrade the data plane',
    })
  }
  const report = audit as Record<string, unknown>

  if (command.json) {
    // The snapshot is passed through: the producer owns the field meanings, and
    // re-shaping them here would invent a second contract.
    printJson({ ok: true, base, audit: report })
    return 0
  }

  const head = headOf(field(report, 'head'))
  const undurable = headOf(field(report, 'lastUndurableHead'))
  const undurableReason = field(report, 'lastUndurableHeadReason')
  const anchors = field(report, 'anchors')
  const anchorObject = isRecord(anchors) ? anchors : undefined
  const latestAnchor = anchorObject === undefined ? undefined : headOf(field(anchorObject, 'latest'))
  const latestRaw = latestAnchor === undefined ? undefined : field(anchorObject!, 'latest')
  const latestAt = isRecord(latestRaw) ? field(latestRaw, 'at') : undefined
  let anchorText = 'unknown (not reported by this build)'
  if (anchorObject !== undefined) {
    anchorText = `${countOf(field(anchorObject, 'count'))} anchor(s)`
    if (latestAnchor !== undefined) {
      anchorText += `, latest seq ${String(latestAnchor.seq)} ${latestAnchor.hash}`
      if (typeof latestAt === 'string') anchorText += ` at ${latestAt}`
    }
  }
  const chainId = field(report, 'chainId')
  const ledgerId = field(report, 'ledgerId')

  console.log(`aifudogs audit status — ${base}`)
  console.log(line('chain:', typeof chainId === 'string' ? chainId : 'checkpoints are off'))
  console.log(line('ledger:', typeof ledgerId === 'string' ? ledgerId : 'checkpoints are off'))
  console.log(line('head:', head === undefined
    ? 'no record appended yet'
    : `seq ${String(head.seq)} ${head.hash}`))
  console.log(line('unanchored:', field(report, 'unanchored') === null || field(report, 'unanchored') === undefined
    ? 'unknown (not reported by this build)'
    : `${countOf(field(report, 'unanchored'))} record(s) since the newest anchor`))
  console.log(line('last undurable head:', undurable !== undefined
    ? `seq ${String(undurable.seq)} ${undurable.hash}`
    : typeof undurableReason === 'string' ? `none (${undurableReason})` : 'none reported'))
  console.log(line('anchors:', anchorText))
  console.log(line('backlog:', `${countOf(field(report, 'backlogRecords'))} record(s) / ${countOf(field(report, 'backlogBytes'))} B unwritten`))
  console.log(line('dropped:', `${countOf(field(report, 'dropped'))} record(s) refused by the writer`))
  console.log(line('verified:', field(report, 'verified') === true
    ? 'verified'
    : field(report, 'verified') === false ? 'not verified' : 'not checked'))
  console.log(line('checked at:', typeof field(report, 'checkedAt') === 'string' ? String(field(report, 'checkedAt')) : 'unknown'))
  return 0
}
/** Dispatch the two non-producer audit subcommands from `main.ts`. */
export async function runAuditCommand(command: AuditCommand): Promise<number> {
  if (command.sub === 'verify') return runAuditVerify(command)
  if (command.sub === 'status') return runAuditStatus(command)
  return refuse(command, {
    stage: 'audit',
    cause: `${command.sub} is not an audit verify/status subcommand`,
    expected: 'verify or status',
    received: command.sub,
    next: AUDIT_STATUS_USAGE,
  })
}
