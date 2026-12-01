// SPDX-License-Identifier: Apache-2.0
/**
 * Rescope the vendored framework layer from the harness's `@deepseek-ai`
 * scope to the gateway's own `@aifudogs` scope (decision D13), and undo that
 * rescope with `--reverse`.
 *
 * The harness's own codemod (`scripts/rescope-vendor.ts` in deepseek-harness)
 * rewrites a whole monorepo, including product prose, fixtures and the
 * `cordis/*` extension event domain. The gateway vendors only the framework
 * layer, so this codemod is deliberately narrower: it rewrites the nine
 * vendored package names as complete, quoted module tokens, and nothing else.
 *
 * The token rule requires a quote immediately left of the package name and a
 * quote (optionally after a `/subpath`) immediately right. That excludes
 * `cordis.yml`, the Loader's `cordis:` builtin prefix, `Symbol.for('schemastery')`
 * and the `vendor:` metadata field, and makes the rewrite idempotent — the
 * rescoped name's own `cordis` segment is preceded by `/`.
 *
 * Usage: `pnpm run rescope:vendor [--apply|--check] [--reverse]`.
 * Without a mode it reports what would change. `--check` asserts the
 * post-state: no residue, and a second `--apply` would be a no-op.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** One vendored package's harness-scoped name and its gateway-scoped name. */
interface Rename {
  readonly scoped: string
  readonly upstream: string
}

/** The mapping this codemod applies; `vendor/README.md` carries the same table. */
const RENAMES: readonly Rename[] = [
  { upstream: '@deepseek-ai/cordis-plugin-logger-console', scoped: '@aifudogs/cordis-plugin-logger-console' },
  { upstream: '@deepseek-ai/cordis-plugin-hmr', scoped: '@aifudogs/cordis-plugin-hmr' },
  { upstream: '@deepseek-ai/cordis-plugin-timer', scoped: '@aifudogs/cordis-plugin-timer' },
  { upstream: '@deepseek-ai/cordis-plugin-group', scoped: '@aifudogs/cordis-plugin-group' },
  { upstream: '@deepseek-ai/cordis-plugin-include', scoped: '@aifudogs/cordis-plugin-include' },
  { upstream: '@deepseek-ai/cordis-plugin-loader', scoped: '@aifudogs/cordis-plugin-loader' },
  { upstream: '@deepseek-ai/cosmokit', scoped: '@aifudogs/cosmokit' },
  { upstream: '@deepseek-ai/schemastery', scoped: '@aifudogs/schemastery' },
  { upstream: '@deepseek-ai/cordis', scoped: '@aifudogs/cordis' },
]

const EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md'] as const

/**
 * The trees the codemod owns. The design docs are deliberately excluded: they
 * record the harness's scope as it was when they were written, and the
 * mapping is documented once in `vendor/README.md`.
 */
const ROOTS = ['vendor', 'packages'] as const

/** Build the quoted-token matcher for one package name. */
function tokenPattern(name: string): RegExp {
  return new RegExp(`(['"\`])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/[^'"\`]*)?\\1`, 'g')
}

function rewrite(text: string, reverse: boolean): { text: string; count: number } {
  let count = 0
  let out = text
  for (const rename of RENAMES) {
    const from = reverse ? rename.scoped : rename.upstream
    const to = reverse ? rename.upstream : rename.scoped
    out = out.replace(tokenPattern(from), (match, quote: string, subpath: string | undefined) => {
      count++
      return `${quote}${to}${subpath ?? ''}${quote}`
    })
  }
  return { text: out, count }
}

function* walk(dir: string): Generator<string> {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry === 'lib' || entry === '.git') continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* walk(full)
    } else if (EXTENSIONS.some(ext => entry.endsWith(ext))) {
      yield full
    }
  }
}

const reverse = process.argv.includes('--reverse')
const apply = process.argv.includes('--apply')
const check = process.argv.includes('--check')

let changedFiles = 0
let totalReplacements = 0

for (const dir of ROOTS) {
  for (const file of walk(join(root, dir))) {
    const before = readFileSync(file, 'utf8')
    const { text, count } = rewrite(before, reverse)
    if (count === 0) continue
    totalReplacements += count
    changedFiles++
    if (apply) {
      writeFileSync(file, text)
      console.log(`${reverse ? 'reverted' : 'rescoped'} ${count} token(s) in ${file.slice(root.length + 1)}`)
    } else {
      console.log(`${count} token(s) in ${file.slice(root.length + 1)}`)
    }
  }
}

if (apply) {
  console.log(`\n${totalReplacements} token(s) across ${changedFiles} file(s) rewritten.`)
  process.exit(0)
}

if (check) {
  // The post-state must be clean: a second pass finds nothing to rewrite.
  let residue = 0
  for (const dir of ROOTS) {
    for (const file of walk(join(root, dir))) {
      const { count } = rewrite(readFileSync(file, 'utf8'), reverse)
      residue += count
    }
  }
  if (residue > 0) {
    console.error(`rescope: ${residue} token(s) still carry the ${reverse ? 'gateway' : 'harness'} scope. Run \`pnpm run rescope:vendor${reverse ? ' --reverse' : ''}\`.`)
    process.exit(1)
  }
  console.log('rescope: no residue — the vendored tree carries exactly one scope.')
  process.exit(0)
}

console.log(`\n${totalReplacements} token(s) across ${changedFiles} file(s) would be rewritten. Run with --apply.`)
