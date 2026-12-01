#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * The only supported entry point for the local-only console E2E suite.
 *
 *   node scripts/console-e2e.ts --list
 *   node scripts/console-e2e.ts --batch govern
 *   node scripts/console-e2e.ts --screens org,keys --dry-run
 *
 * Resolution (flags, batch, config and temp config path) lives in
 * `harness/config.ts`; this script only selects specs, checks prerequisites,
 * prints the exact command and hands off to vitest. Exit codes: 0 pass,
 * 2 usage, 3 prerequisite, 4 test failure.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  BATCHES,
  CONFIG_FILE,
  E2EUsageError,
  REPO_ROOT,
  USAGE,
  VALID_SCREENS,
  resolveRun,
  specFileFor,
} from '../tests/integration/console-e2e/harness/config.ts'
import type { ResolvedRun } from '../tests/integration/console-e2e/harness/config.ts'
import { chromePath } from '../tests/integration/helpers/cdp.ts'

/** Shell-quote one argv token for the printed, reproducible command. */
function quote(token: string): string {
  return /^[A-Za-z0-9_./:=@-]+$/.test(token)
    ? token
    : `'${token.replace(/'/g, "'\\''")}'`
}

/** Print batches, screen ids and their spec paths. */
function printList(): void {
  process.stdout.write('Batches:\n')
  for (const [batch, screens] of Object.entries(BATCHES)) {
    process.stdout.write(`  ${batch}: ${screens.join(', ')}\n`)
  }
  process.stdout.write(`\nScreens (${String(VALID_SCREENS.length)} ids) and spec paths:\n`)
  for (const screen of VALID_SCREENS) {
    process.stdout.write(`  ${screen.padEnd(22)} ${specFileFor(screen)}\n`)
  }
}

/** Missing prerequisites, in a stable order. Spec files are shown, not gated. */
function missingPrerequisites(run: ResolvedRun): readonly string[] {
  const missing: string[] = []
  if (!existsSync(CONFIG_FILE)) missing.push(`tracked config ${CONFIG_FILE}`)
  if (!existsSync(run.configPath)) missing.push(`resolved config ${run.configPath}`)
  const dist = resolve(REPO_ROOT, run.config.console.dist, 'index.html')
  if (!existsSync(dist)) missing.push(`built console ${dist} (run pnpm run build:console)`)
  const chrome = run.config.chrome === undefined ? chromePath() : run.config.chrome
  if (chrome === undefined || !existsSync(chrome)) {
    missing.push(`Chrome binary ${run.config.chrome ?? '(no AIFUDOGS_CHROME or known candidate)'}`)
  }
  if (run.config.upstream.mode === 'omlx') {
    const key = process.env[run.config.upstream.apiKeyEnv]
    if (key === undefined || key.length === 0) {
      missing.push(`credential in ${run.config.upstream.apiKeyEnv} (omlx mode)`)
    }
  }
  return missing
}

/** The exact argv handed to vitest, also printed by --dry-run. */
function vitestArgs(specs: readonly string[], reporters: readonly string[]): readonly string[] {
  // Every spec starts its own `aifudogs serve` + Chrome. Unbounded file
  // parallelism would start 20 process trees at once on a laptop and turn a
  // functional failure into a port timeout; two workers keep the gate honest.
  return [
    'exec', 'vitest', 'run', '--maxWorkers=2', '--testTimeout=120000',
    ...specs, ...reporters.map(name => `--reporter=${name}`),
  ]
}

async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes('--list')) {
    printList()
    return 0
  }

  const run = resolveRun(argv)
  const specs = run.screens.map(specFileFor)
  const args = vitestArgs(specs, run.reporters)
  const command = ['pnpm', ...args].map(quote).join(' ')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const reportDir = resolve(REPO_ROOT, run.config.report, stamp)

  process.stdout.write([
    `Batch: ${run.batch}`,
    `Screens: ${run.screens.join(', ')}`,
    `Upstream: ${run.config.upstream.mode} (${run.config.upstream.model} at ${run.config.upstream.url})`,
    '',
    `Command: ${command}`,
    'Environment:',
    '  AIFUDOGS_CONSOLE_E2E=1',
    `  AIFUDOGS_E2E_CONFIG=${run.configPath}`,
    `  AIFUDOGS_E2E_REPORT=${reportDir}`,
    '  + inherited process.env',
    '',
    'Spec files:',
    ...specs.map(spec => `  ${existsSync(resolve(REPO_ROOT, spec)) ? 'found  ' : 'missing'} ${spec}`),
    '',
    'Prerequisites:',
  ].join('\n'))

  const missing = missingPrerequisites(run)
  for (const label of missing) process.stdout.write(`  MISSING ${label}\n`)
  if (missing.length === 0) process.stdout.write('  all present\n')

  if (run.dryRun) {
    process.stdout.write(missing.length === 0 ? '\nDry run: ready.\n' : '\nDry run: prerequisites missing.\n')
    return missing.length === 0 ? 0 : 3
  }
  if (missing.length > 0) {
    process.stderr.write('Refusing to run: prerequisites are missing.\n')
    return 3
  }

  mkdirSync(reportDir, { recursive: true })
  return await new Promise<number>((resolveExit) => {
    const child = spawn('pnpm', [...args], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        AIFUDOGS_CONSOLE_E2E: '1',
        AIFUDOGS_E2E_CONFIG: run.configPath,
        AIFUDOGS_E2E_REPORT: reportDir,
      },
    })
    child.once('error', (error) => {
      process.stderr.write(`cannot start vitest: ${error.message}\n`)
      resolveExit(4)
    })
    child.once('exit', (code, signal) => {
      resolveExit(code === 0 && signal === null ? 0 : 4)
    })
  })
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`${message}\n`)
    if (error instanceof E2EUsageError && !message.includes('Usage:')) {
      process.stderr.write(`${USAGE}\n`)
    }
    process.exitCode = 2
  },
)
