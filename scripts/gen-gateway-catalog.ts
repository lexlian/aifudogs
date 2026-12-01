// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway event catalog.
 *
 * The harness generates a catalog of every Cordis event its packages declare
 * and verifies it in CI, so the event vocabulary is a reviewed artefact rather
 * than a grep. The gateway does the same for the events the plugin runtime
 * emits and the hooks the phase layer owns.
 *
 * The scan covers **source only** — tests exercise the vocabulary, they do
 * not extend it. The phase list is read from the `PHASES` table itself, so
 * the catalog and the runtime cannot drift apart.
 *
 * Usage: `node scripts/gen-gateway-catalog.ts` writes
 * `docs/gateway-catalog.json`; `node scripts/gen-gateway-catalog.ts --check`
 * fails when the generated catalog does not match the file.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const outputPath = join(root, 'docs/gateway-catalog.json')
const phaseSourcePath = join(root, 'packages/plugin/src/phase.ts')

/** Walk a package's `src` tree, skipping tests and build output. */
function* walkSource(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'lib' || entry === 'tests') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walkSource(full)
    } else if (entry.endsWith('.ts')) {
      yield full
    }
  }
}

/** The events the runtime emits or listens for, from its source. */
function findEvents(): string[] {
  const events = new Set<string>()
  for (const file of walkSource(join(root, 'packages'))) {
    const source = readFileSync(file, 'utf8')
    const EVENT_CALL = /(?:emitGuarded|emit|on|dispatch|parallel|serial|bail|waterfall)\([^)]*?['"](gateway\/[a-z0-9/_-]+)['"]/g
    for (const match of source.matchAll(EVENT_CALL)) {
      if (match[1]) events.add(match[1])
    }
    for (const match of source.matchAll(/= '(gateway\/[a-z0-9/_-]+)'/g)) {
      if (match[1]) events.add(match[1])
    }
  }
  return [...events].sort()
}

/** The phases the runtime owns, read from the `PHASES` table. */
function findPhases(): string[] {
  const source = readFileSync(phaseSourcePath, 'utf8')
  const table = source.match(/export const PHASES = \{([\s\S]*?)\} as const/)
  if (!table) return []
  const phases = [...table[1]!.matchAll(/^\s{2}([a-zA-Z]+):/gm)].map(match => match[1]!)
  return phases
}

const catalog = {
  schema: 'aifudogs.gateway-catalog/v1',
  events: findEvents(),
  phases: findPhases(),
  runtime: {
    events: ['gateway/plugin-order', 'gateway/plugin-error'],
    metrics: ['gateway_plugin_error_total', 'gateway_plugin_degraded_allowed_total'],
  },
}

const serialized = `${JSON.stringify(catalog, null, 2)}\n`

if (process.argv.includes('--check')) {
  const current = readFileSync(outputPath, 'utf8')
  if (current !== serialized) {
    console.error('✗ the gateway catalog is stale — run `node scripts/gen-gateway-catalog.ts`')
    process.exit(1)
  }
  console.log(`✓ the gateway catalog is current (${catalog.events.length} events, ${catalog.phases.length} phases).`)
  process.exit(0)
}

writeFileSync(outputPath, serialized)
console.log(`wrote docs/gateway-catalog.json (${catalog.events.length} events, ${catalog.phases.length} phases).`)
