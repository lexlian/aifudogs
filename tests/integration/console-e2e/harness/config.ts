// SPDX-License-Identifier: Apache-2.0
/**
 * CLI/config resolution for the local-only console E2E suite.
 *
 * One table ({@link BATCHES}) owns batch membership and one resolver owns the
 * flags, so `--list`, `--dry-run` and the real run cannot disagree about which
 * spec files a batch means. The resolved config is written to a temp JSON file
 * because vitest children receive one `AIFUDOGS_E2E_CONFIG` path rather than a
 * pile of flags; the file never carries a credential, only its env var name.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The repository root, derived from this file rather than the caller's cwd. */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../../../', import.meta.url)))

/** The tracked, secret-free suite config (environment names only, no credential). */
export const CONFIG_FILE = join(REPO_ROOT, 'tests/integration/console-e2e/config.json')

/** The 17 manifest screens (`SCREENS` in console-app/src/lib/manifest.ts). */
export const ALL_SCREENS = [
  'overview', 'egress', 'spend', 'cache', 'audit',
  'org', 'keys', 'budgets', 'content-safety',
  'routing', 'virtual-models', 'pricing', 'gateway-bundle-config',
  'user-management', 'credential', 'plugins', 'settings',
] as const

/** Cross-page specs: journeys, negative paths, dimensions and reconciliation. */
export const CROSS_PAGE_SCREENS = ['journeys', 'degrade', 'matrix', 'observability'] as const

/** Every id `--screens` accepts. */
export const VALID_SCREENS = [...ALL_SCREENS, ...CROSS_PAGE_SCREENS] as const

/** A screen id or one of the cross-page spec ids. */
export type ScreenId = typeof VALID_SCREENS[number]

/** The spec a screen id maps to, by convention. */
export function specFileFor(screen: string): string {
  return `tests/integration/console-e2e/specs/${screen}.spec.ts`
}

/** Batch → screen/spec ids. `matrix` omits the standalone journey/degrade specs. */
export const BATCHES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  govern: ['org', 'keys', 'budgets', 'content-safety', 'user-management'],
  serve: ['routing', 'virtual-models', 'pricing', 'gateway-bundle-config'],
  observe: ['overview', 'spend', 'cache', 'audit', 'egress', 'plugins'],
  system: ['settings', 'user-management', 'credential', 'plugins'],
  journeys: ['journeys'],
  degrade: ['degrade'],
  matrix: [...ALL_SCREENS, 'matrix', 'observability'],
  all: [...ALL_SCREENS, ...CROSS_PAGE_SCREENS],
})

/** Human-facing CLI help; shared by the runner's error path and `--list`. */
export const USAGE = [
  'Usage: node scripts/console-e2e.ts [--list] [options]',
  '',
  'Local-only console E2E driver (no CI job, by design).',
  '',
  'Options:',
  '  --list              list batches, screen ids and spec paths; run nothing',
  '  --batch <name>      ' + Object.keys(BATCHES).join(' | ') + ' (default: all)',
  '  --screens <csv>     screen/spec ids, intersected with the batch',
  '                      ' + VALID_SCREENS.join(', '),
  '  --upstream <mode>   mock | replay | omlx (default: from local config)',
  '  --model <id>        override the served model id',
  '  --model-url <url>   override the upstream base URL',
  '  --report <path>     report base directory',
  '  --reporter <name>   vitest reporter (repeatable; also --reporter=name)',
  '  --dry-run           print the command and prerequisites, run nothing',
  '',
  'Env: AIFUDOGS_CHROME, AIFUDOGS_CONSOLE_DIR, AIFUDOGS_LOCAL_LLM_URL,',
  '     AIFUDOGS_LOCAL_LLM_MODEL, AIFUDOGS_LOCAL_LLM_KEY (credential only).',
  '',
  'Exit: 0 pass, 2 usage, 3 prerequisite, 4 test failure.',
].join('\n')

/** A bad flag, batch, screen or value. The runner maps this to exit code 2. */
export class E2EUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'E2EUsageError'
  }
}

/** The local config's shape. Only an env var *name* is stored, never a key. */
export interface E2EConfig {
  chrome?: string
  upstream: {
    mode: 'mock' | 'replay' | 'omlx'
    url: string
    model: string
    apiKeyEnv: string
  }
  console: { dist: string }
  report: string
  timeoutMs: number
}

/** Everything the runner and the specs need after flag resolution. */
export interface ResolvedRun {
  config: E2EConfig
  batch: string
  screens: readonly string[]
  reporters: readonly string[]
  dryRun: boolean
  configPath: string
}

/** Modes accepted by `--upstream` and the config file. */
const MODES = ['mock', 'replay', 'omlx'] as const

/** Fail for an unknown flag or a flag with no value. */
function takeValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw new E2EUsageError(`${flag} needs a value`)
  }
  return value
}

/** Parse and validate the tracked config, applying env overrides. */
function loadConfig(): E2EConfig {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) as unknown
  } catch (error) {
    throw new E2EUsageError(`cannot read ${CONFIG_FILE}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new E2EUsageError(`${CONFIG_FILE} must hold a JSON object`)
  }
  const source = raw as Record<string, unknown>
  const upstream = source.upstream
  const consoleDir = source.console
  if (upstream === null || typeof upstream !== 'object' || Array.isArray(upstream)) {
    throw new E2EUsageError('config.upstream must be an object')
  }
  if (consoleDir === null || typeof consoleDir !== 'object' || Array.isArray(consoleDir)) {
    throw new E2EUsageError('config.console must be an object')
  }
  const up = upstream as Record<string, unknown>
  const con = consoleDir as Record<string, unknown>
  const mode = up.mode
  if (typeof mode !== 'string' || !MODES.includes(mode as E2EConfig['upstream']['mode'])) {
    throw new E2EUsageError(`config.upstream.mode must be one of ${MODES.join(', ')}`)
  }
  for (const key of ['url', 'model', 'apiKeyEnv'] as const) {
    if (typeof up[key] !== 'string' || (up[key] as string).length === 0) {
      throw new E2EUsageError(`config.upstream.${key} must be a non-empty string`)
    }
  }
  if (typeof con.dist !== 'string' || con.dist.length === 0) {
    throw new E2EUsageError('config.console.dist must be a non-empty string')
  }
  if (typeof source.report !== 'string' || source.report.length === 0) {
    throw new E2EUsageError('config.report must be a non-empty string')
  }
  if (typeof source.timeoutMs !== 'number' || !Number.isFinite(source.timeoutMs) || source.timeoutMs <= 0) {
    throw new E2EUsageError('config.timeoutMs must be a positive number')
  }
  if (source.chrome !== undefined && source.chrome !== null && typeof source.chrome !== 'string') {
    throw new E2EUsageError('config.chrome must be a string or null')
  }

  const config: E2EConfig = {
    ...(typeof source.chrome === 'string' ? { chrome: source.chrome } : {}),
    upstream: {
      mode: mode as E2EConfig['upstream']['mode'],
      url: up.url as string,
      model: up.model as string,
      apiKeyEnv: up.apiKeyEnv as string,
    },
    console: { dist: con.dist },
    report: source.report,
    timeoutMs: source.timeoutMs,
  }
  // Env overrides. `AIFUDOGS_LOCAL_LLM_KEY` is deliberately NOT copied into
  // the config: `apiKeyEnv` names it, so the child inherits the value and the
  // temp JSON stays secret-free (design doc §19).
  const chrome = process.env.AIFUDOGS_CHROME
  const dist = process.env.AIFUDOGS_CONSOLE_DIR
  const url = process.env.AIFUDOGS_LOCAL_LLM_URL
  const model = process.env.AIFUDOGS_LOCAL_LLM_MODEL
  if (chrome !== undefined && chrome.length > 0) config.chrome = chrome
  if (dist !== undefined && dist.length > 0) config.console.dist = dist
  if (url !== undefined && url.length > 0) config.upstream.url = url
  if (model !== undefined && model.length > 0) config.upstream.model = model
  return config
}

/**
 * Resolve argv into a run. Writes the resolved config to a temp file and
 * returns its absolute path for `AIFUDOGS_E2E_CONFIG`.
 * @param argv - arguments after the script name (`--list` is accepted but the
 * runner handles it before calling this).
 * @returns the resolved run.
 * @throws {E2EUsageError} for any unknown flag, batch, screen or bad value.
 */
export function resolveRun(argv: readonly string[]): ResolvedRun {
  let batch = 'all'
  let requested: string[] = []
  let mode: E2EConfig['upstream']['mode'] | undefined
  let model: string | undefined
  let modelUrl: string | undefined
  let report: string | undefined
  const reporters: string[] = []
  let dryRun = false

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--list') continue // handled by the runner
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--batch') {
      batch = takeValue(argv, index++, '--batch')
      continue
    }
    if (arg === '--screens') {
      const csv = takeValue(argv, index++, '--screens')
      requested = csv.split(',').map(entry => entry.trim()).filter(entry => entry.length > 0)
      continue
    }
    if (arg === '--upstream') {
      mode = takeValue(argv, index++, '--upstream') as E2EConfig['upstream']['mode']
      continue
    }
    if (arg === '--model') {
      model = takeValue(argv, index++, '--model')
      continue
    }
    if (arg === '--model-url') {
      modelUrl = takeValue(argv, index++, '--model-url')
      continue
    }
    if (arg === '--report') {
      report = takeValue(argv, index++, '--report')
      continue
    }
    if (arg === '--reporter') {
      reporters.push(takeValue(argv, index++, '--reporter'))
      continue
    }
    if (arg.startsWith('--reporter=')) {
      const value = arg.slice('--reporter='.length)
      if (value.length === 0) throw new E2EUsageError('--reporter needs a value')
      reporters.push(value)
      continue
    }
    throw new E2EUsageError(`unknown option: ${arg}\n${USAGE}`)
  }

  const members = BATCHES[batch]
  if (members === undefined) {
    throw new E2EUsageError(`unknown batch "${batch}"; valid batches: ${Object.keys(BATCHES).join(', ')}`)
  }
  for (const screen of requested) {
    if (!VALID_SCREENS.includes(screen as ScreenId)) {
      throw new E2EUsageError(`unknown screen "${screen}"; valid ids: ${VALID_SCREENS.join(', ')}`)
    }
  }
  if (mode !== undefined && !MODES.includes(mode)) {
    throw new E2EUsageError(`unknown upstream mode "${mode}"; valid modes: ${MODES.join(', ')}`)
  }

  const config = loadConfig()
  if (mode !== undefined) config.upstream.mode = mode
  if (model !== undefined) config.upstream.model = model
  if (modelUrl !== undefined) config.upstream.url = modelUrl
  if (report !== undefined) config.report = report

  const screens = requested.length === 0
    ? [...members]
    : members.filter(screen => requested.includes(screen))
  if (screens.length === 0) {
    throw new E2EUsageError(
      `no screens selected: --screens ${requested.join(',')} does not intersect batch "${batch}"`,
    )
  }

  const directory = mkdtempSync(join(tmpdir(), 'aifudogs-console-e2e-config-'))
  const configPath = join(directory, 'config.json')
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')

  return { config, batch, screens, reporters, dryRun, configPath }
}
