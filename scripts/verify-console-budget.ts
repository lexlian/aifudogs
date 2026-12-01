// SPDX-License-Identifier: Apache-2.0
/**
 * The console bundle-budget gate.
 *
 * The initial route — the entry module and stylesheet `dist/index.html`
 * references — must stay within 250 KB gzip. Screens are lazy per route
 * (D-C10-2), so the shared chunks a screen pulls on navigation are outside
 * this measurement; what it protects is the shell + router + shared
 * primitives a first paint must load.
 *
 * It reads the build, not a dev server: run `pnpm run build:console` first
 * (`pnpm run build` does). A missing build is a failure, not a skip — a gate
 * that passes because it measured nothing is worse than no gate.
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')
const dist = join(root, 'packages/console-app/dist')
const index = join(dist, 'index.html')
/** The first-paint budget, in bytes of gzip. */
const BUDGET_BYTES = 250 * 1024

if (!existsSync(index)) {
  console.error('✗ the console is not built: packages/console-app/dist/index.html is missing')
  console.error('  run `pnpm run build:console` (or `pnpm run build`) first')
  process.exit(1)
}

const html = readFileSync(index, 'utf8')
const assets = [
  ...html.matchAll(/<script[^>]+src="([^"]+)"/g),
  ...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g),
].map(match => match[1] ?? '')

if (assets.length === 0) {
  console.error('✗ index.html references no entry module or stylesheet; the build is malformed')
  process.exit(1)
}

const measured: Array<{ readonly asset: string; readonly gzip: number; readonly raw: number }> = []
for (const url of assets) {
  // Vite writes `/console/assets/...`; the file lives under dist/assets/...
  const relative = url.replace(/^\/console\//, '').replace(/^\//, '')
  const file = join(dist, relative)
  if (!existsSync(file)) {
    console.error(`✗ index.html references ${url}, but ${relative} is missing from the build`)
    process.exit(1)
  }
  const bytes = readFileSync(file)
  measured.push({ asset: relative, raw: bytes.byteLength, gzip: gzipSync(bytes).byteLength })
}

const total = measured.reduce((sum, entry) => sum + entry.gzip, 0)
for (const entry of measured) {
  console.log(`  ${entry.asset}  ${(entry.raw / 1024).toFixed(1)} KB raw · ${(entry.gzip / 1024).toFixed(1)} KB gzip`)
}

if (total > BUDGET_BYTES) {
  console.error(`✗ the initial route is ${(total / 1024).toFixed(1)} KB gzip; the budget is ${(BUDGET_BYTES / 1024).toFixed(0)} KB`)
  process.exit(1)
}

console.log(`✓ the initial route is ${(total / 1024).toFixed(1)} KB gzip, within the ${(BUDGET_BYTES / 1024).toFixed(0)} KB budget`)
