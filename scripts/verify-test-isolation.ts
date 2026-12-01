// SPDX-License-Identifier: Apache-2.0
/**
 * The test-isolation register gate.
 *
 * The `unit` project runs 402 specs with isolate:false, so its worker shares a
 * module registry and `process.env` between files. Specs that mock modules,
 * spy on shared objects, stub globals, install fake timers or write the
 * environment cannot live there: the leak is silent — a `vi.mock` factory is
 * ignored when another file already imported the module, and the test passes
 * while testing the real thing.
 *
 * This gate re-derives the carrier set from the sources and compares it with
 * `tests/isolation.tsv`. It also proves every spec on disk is claimed by
 * exactly one lane, so no test silently disappears from the split.
 *
 * Usage:
 *   node scripts/verify-test-isolation.ts
 *   node scripts/verify-test-isolation.ts --json
 *   node scripts/verify-test-isolation.ts --break  # prove the gate can fail
 */

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  REGISTER_PATH,
  checkIsolation,
  parseRegister,
  specFiles,
  type IsolationFailure,
  type RegisterFailure,
} from './lib/test-lanes.ts'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** Repo-relative path → source, for every spec under the Vitest include globs. */
function sourcesOf(files: readonly string[]): Map<string, string> {
  return new Map(files.map(file => [file, readFileSync(join(root, file), 'utf8')]))
}

function main(argv: readonly string[]): number {
  const json = argv.includes('--json')
  const proveBreak = argv.includes('--break')

  const text = readFileSync(join(root, REGISTER_PATH), 'utf8')
  const { rows, failures: parseFailures } = parseRegister(text)
  const files = specFiles(root)
  const sources = sourcesOf(files)

  if (proveBreak) {
    // A spec that mocks a module but has no register row must be caught.
    const probe = 'packages/core/tests/isolation-leak-probe.spec.ts'
    const probeSources = new Map(sources)
    probeSources.set(probe, "import { vi } from 'vitest'\nvi.mock('node:fs')\n")
    const injected = checkIsolation(rows, probeSources, [...files, probe])
    const caught = injected.filter(failure => failure.code === 'unregisteredCarrier' && failure.message.includes(probe))
    if (caught.length === 0) {
      console.error('✗ --break proof: an unregistered vi.mock spec was not detected — the gate is a no-op.')
      return 1
    }
    console.log(`✓ --break proof: the gate catches an unregistered carrier (${caught[0]!.message})`)
    return 0
  }

  const failures: Array<IsolationFailure | RegisterFailure> = [
    ...parseFailures,
    ...checkIsolation(rows, sources, files),
  ]

  if (json) {
    console.log(JSON.stringify({
      ok: failures.length === 0,
      registerRows: rows.length,
      specFiles: files.length,
      failures,
    }))
  } else {
    console.log(`  ${String(rows.length)} registered carriers, ${String(files.length)} specs under the lane globs`)
    for (const failure of failures) console.error(`  ✗ ${failure.message}`)
    if (failures.length > 0) {
      console.error(`✗ isolation register failed — a carrier is unregistered, stale, or a spec has no lane.`)
    } else {
      console.log('✓ every carrier is registered and every spec has exactly one lane.')
    }
  }
  return failures.length === 0 ? 0 : 1
}

try {
  process.exitCode = main(process.argv.slice(2))
} catch (error) {
  console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
