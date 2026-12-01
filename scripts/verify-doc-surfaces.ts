// SPDX-License-Identifier: Apache-2.0
/**
 * The doc-surface gate.
 *
 * A doc that restates a code constant drifts: the quickstart wrote a flat
 * config file the CLI now refuses, and the guide claimed a default config
 * path the CLI never reads. Both were true sentences when they were written.
 *
 * This gate makes four checks derive from their code owners:
 *
 * 1. **The default config path.** `DEFAULT_CONFIG_PATH` in
 *    `cli/src/config.ts` owns it; the guide must name the same literal, and
 *    a bare `gateway.config.yaml` is only allowed
 *    where the path is explicit (an `--config` argument, a file the operator
 *    creates, a container mount).
 * 2. **The config fences.** The six-key schema owns the document shape. A
 *    config fence in the guide carries a marker — `# deployment-config` for a
 *    whole document, `# deployment-config fragment: <section>` for a part of
 *    one — and the gate checks the keys against the schema parsed from the
 *    code owner. An unmarked fence that mentions a config key fails.
 * 3. **The `verify:all` chain.** `package.json` owns it; `AGENTS.md` lists
 *    the same steps in the same order.
 * 4. **The command surface.** The shipped help text owns it; the guide's CLI
 *    reference must list exactly the same commands.
 *
 * Dependency-free: node:fs / node:path / node:url only, read-only, no writes.
 * Run from anywhere; paths are resolved against the repository root.
 *
 * Usage:
 *   node scripts/verify-doc-surfaces.ts
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The code owner of the config surface. */
export const CONFIG_SOURCE = 'packages/cli/src/config.ts'

/** The owner of the gate chain. */
export const MANIFEST_SOURCE = 'package.json'

/** The owner of the shipped help text. */
export const HELP_SOURCE = 'packages/i18n/src/locales/en.ts'

/** The CLI guide. */
export const GUIDE = 'docs/using-the-cli-and-test-client.md'

/** The agent instructions. */
export const AGENTS = 'AGENTS.md'

/** The heading that anchors the guide's exhaustive CLI reference. */
export const GUIDE_REFERENCE_HEADING = '## 3. CLI reference'

/** The markers a config fence carries. */
export const DOCUMENT_MARKER = '# deployment-config'
export const FRAGMENT_MARKER = '# deployment-config fragment:'

/**
 * The keys a registry or budget seed document also uses.
 *
 * `version` and `models` are flat config keys too, so a fence that only
 * carries them is a registry/budget seed rather than a deployment config.
 */
const OTHER_DOCUMENT_KEYS = new Set(['version', 'models'])

/** The file name the default path ends in. */
const CONFIG_FILE_NAME = 'gateway.config.yaml'

// ---------------------------------------------------------------------------
// The schema, parsed from the code owner
// ---------------------------------------------------------------------------

/** The six-key schema, as the code owner declares it. */
export interface ConfigSchema {
  /** `DEFAULT_CONFIG_PATH` — the path the CLI reads when none is given. */
  readonly defaultPath: string
  /** `CONFIG_DOCUMENT_KEYS` — the accepted top-level keys. */
  readonly documentKeys: readonly string[]
  /** The accepted keys of every section, keyed by section name. */
  readonly sectionKeys: Readonly<Record<string, readonly string[]>>
  /** `FLAT_KEY_REPLACEMENTS` — the keys the six-key schema replaced. */
  readonly flatKeys: readonly string[]
}

/** The quoted names in a TypeScript array or set literal. */
function quotedNames(body: string): string[] {
  const names: string[] = []
  const pattern = /'([^']+)'/g
  let match = pattern.exec(body)
  while (match !== null) {
    names.push(match[1]!)
    match = pattern.exec(body)
  }
  return names
}

/**
 * Parse the config schema out of `cli/src/config.ts`.
 *
 * Everything is read from the owner, so the gate never carries a second copy
 * of the key sets (the drift this gate exists to catch).
 * @param source - the file text.
 * @returns the schema, or `null` when an owner declaration cannot be read.
 */
export function parseConfigSchema(source: string): ConfigSchema | null {
  const path = /export const DEFAULT_CONFIG_PATH = '([^']+)'/.exec(source)
  if (path === null) return null

  const documentBlock = /export const CONFIG_DOCUMENT_KEYS = \[([\s\S]*?)\] as const/.exec(source)
  if (documentBlock === null) return null
  const documentKeys = quotedNames(documentBlock[1] ?? '')
  if (documentKeys.length === 0) return null

  const sectionKeys: Record<string, readonly string[]> = {}
  const bootstrap = /const BOOTSTRAP_KEYS: ReadonlySet<string> = new Set\(\[([\s\S]*?)\]\)/.exec(source)
  if (bootstrap !== null) sectionKeys['bootstrap'] = quotedNames(bootstrap[1] ?? '')
  const deployment = /const DEPLOYMENT_KEYS: ReadonlySet<string> = new Set\(\[([\s\S]*?)\]\)/.exec(source)
  if (deployment !== null) sectionKeys['deploymentConfig'] = quotedNames(deployment[1] ?? '')

  const sections = /validateSection\(document\.(\w+), configPath, '(\w+)', \[([\s\S]*?)\]\)/g
  let section = sections.exec(source)
  while (section !== null) {
    const name = section[2] ?? section[1] ?? ''
    if (name !== '') sectionKeys[name] = quotedNames(section[3] ?? '')
    section = sections.exec(source)
  }

  const flatBlock = /const FLAT_KEY_REPLACEMENTS: Readonly<Record<string, string>> = \{([\s\S]*?)\n\}/.exec(source)
  if (flatBlock === null) return null
  const flatKeys: string[] = []
  const flatPattern = /^\s{2}(\w+):/gm
  let flat = flatPattern.exec(flatBlock[1] ?? '')
  while (flat !== null) {
    flatKeys.push(flat[1]!)
    flat = flatPattern.exec(flatBlock[1] ?? '')
  }
  if (flatKeys.length === 0) return null

  return { defaultPath: path[1]!, documentKeys, sectionKeys, flatKeys }
}

// ---------------------------------------------------------------------------
// Fences
// ---------------------------------------------------------------------------

/** One fenced block. */
export interface Fence {
  /** the 1-based line the fence starts on */
  readonly startLine: number
  /** the info string (the language), empty for a bare fence */
  readonly lang: string
  /** the fenced lines, without the fences themselves */
  readonly body: readonly string[]
}

/** Every fenced block in a text. */
export function fencesOf(text: string): Fence[] {
  const lines = text.split('\n')
  const found: Fence[] = []
  let index = 0
  while (index < lines.length) {
    const open = /^```(\w*)\s*$/.exec(lines[index] ?? '')
    if (open === null) {
      index += 1
      continue
    }
    const startLine = index + 1
    const lang = open[1] ?? ''
    index += 1
    const body: string[] = []
    while (index < lines.length && !/^```\s*$/.test(lines[index] ?? '')) {
      body.push(lines[index] ?? '')
      index += 1
    }
    index += 1
    found.push({ startLine, lang, body })
  }
  return found
}

/** The top-level keys of a YAML fence. */
export function topLevelKeys(body: readonly string[]): string[] {
  const keys: string[] = []
  for (const line of body) {
    if (line.trim() === '') continue
    if (/^\s*#/.test(line)) continue
    if (!/^\S/.test(line)) continue
    const match = /^([A-Za-z_][\w.-]*)\s*:/.exec(line)
    if (match !== null) keys.push(match[1]!)
  }
  return keys
}

/** The marker a config fence carries, if any. */
export interface FenceMarker {
  readonly kind: 'document' | 'fragment'
  /** the section a fragment belongs to */
  readonly section?: string
}

/** Read the marker of a fence. */
export function markerOf(body: readonly string[]): FenceMarker | null {
  for (const line of body) {
    const fragment = /^\s*#\s*deployment-config fragment:\s*([A-Za-z_]\w*)\s*$/.exec(line)
    if (fragment !== null) return { kind: 'fragment', section: fragment[1] }
    if (/^\s*#\s*deployment-config\s*$/.test(line)) return { kind: 'document' }
  }
  return null
}

/** A heredoc that writes a file, as `cat > target <<'EOF' … EOF`. */
export interface Heredoc {
  readonly target: string
  readonly body: readonly string[]
  readonly startLine: number
}

/** Every heredoc in a text that writes a config file. */
export function configHeredocs(text: string): Heredoc[] {
  const found: Heredoc[] = []
  const pattern = /cat\s*>\s*(\S*gateway\.config\.yaml)\s*<<'EOF'\n([\s\S]*?)\nEOF/g
  let match = pattern.exec(text)
  while (match !== null) {
    const target = match[1] ?? ''
    const body = (match[2] ?? '').split('\n')
    found.push({ target, body, startLine: text.slice(0, match.index).split('\n').length })
    match = pattern.exec(text)
  }
  return found
}

// ---------------------------------------------------------------------------
// 1. The default config path
// ---------------------------------------------------------------------------

/**
 * The contexts where a bare `gateway.config.yaml` names an explicit path.
 *
 * The operator chose the path there; it is not a claim about the default.
 */
const EXPLICIT_PATH_CONTEXTS: readonly RegExp[] = [
  /--config\s+\S*gateway\.config\.yaml/,
  /cat\s*>\s*\S*gateway\.config\.yaml/,
  /-v\s+"?\$PWD\/\S*gateway\.config\.yaml/,
  /\/app\/gateway\.config\.yaml/,
  /\]\(\.?\/?gateway\.config\.yaml\)/,
]

/**
 * Check that every config path in the guide is either the owner's literal or
 * an explicitly chosen path.
 * @param files - repo-relative path to file text.
 * @param schema - the parsed schema.
 * @param problems - the accumulator.
 */
export function checkDefaultConfigPath(
  files: ReadonlyMap<string, string>,
  schema: ConfigSchema,
  problems: string[],
): void {
  const literalPrefix = schema.defaultPath.slice(0, schema.defaultPath.length - CONFIG_FILE_NAME.length)
  for (const file of [GUIDE]) {
    const text = files.get(file)
    if (text === undefined) {
      problems.push(`${file}: missing — the default config path has no doc surface`)
      continue
    }
    const lines = text.split('\n')
    const pattern = new RegExp(CONFIG_FILE_NAME.replace(/\./g, '\\.'), 'g')
    let match = pattern.exec(text)
    while (match !== null) {
      const before = text.slice(0, match.index)
      const lineNumber = before.split('\n').length
      const line = lines[lineNumber - 1] ?? ''
      if (!before.endsWith(literalPrefix)) {
        const explicit = EXPLICIT_PATH_CONTEXTS.some(context => context.test(line))
        if (!explicit) {
          problems.push(
            `${file}:${String(lineNumber)}: "${CONFIG_FILE_NAME}" is not the default path (${schema.defaultPath}) and is not an explicit path — ` +
              'a bare file name reads as the default and is wrong',
          )
        }
      }
      match = pattern.exec(text)
    }
  }
}

// ---------------------------------------------------------------------------
// 2. The config fences
// ---------------------------------------------------------------------------

/**
 * Whether a fence mentions a key the deployment schema owns.
 *
 * A registry or budget seed shares `version` (and the registry shares
 * `models`), so those two are excluded: a fence that carries only those is
 * another document, not a deployment config.
 */
function mentionsConfigKey(keys: readonly string[], schema: ConfigSchema): boolean {
  const known = new Set<string>([...schema.flatKeys, ...schema.documentKeys])
  for (const key of keys) {
    if (OTHER_DOCUMENT_KEYS.has(key)) continue
    if (known.has(key)) return true
  }
  return false
}

/**
 * Check the config fences of the guide.
 * @param files - repo-relative path to file text.
 * @param schema - the parsed schema.
 * @param problems - the accumulator.
 */
export function checkConfigFences(
  files: ReadonlyMap<string, string>,
  schema: ConfigSchema,
  problems: string[],
): void {
  const text = files.get(GUIDE)
  if (text === undefined) {
    problems.push(`${GUIDE}: missing — the config fences have no doc surface`)
    return
  }

  const checkDocument = (where: string, keys: readonly string[]): void => {
    for (const key of keys) {
      if (!schema.documentKeys.includes(key)) {
        problems.push(
          `${where}: "${key}" is not a top-level key of the six-key schema (${schema.documentKeys.join(', ')})`,
        )
      }
    }
    for (const required of ['bootstrap', 'deploymentConfig']) {
      if (!keys.includes(required)) {
        problems.push(`${where}: the document has no "${required}" section — the loader refuses it`)
      }
    }
  }

  const checkFragment = (where: string, keys: readonly string[], section: string): void => {
    const allowed = schema.sectionKeys[section]
    if (allowed === undefined) {
      problems.push(`${where}: "${section}" is not a section of the six-key schema`)
      return
    }
    for (const key of keys) {
      if (!allowed.includes(key)) {
        problems.push(`${where}: "${key}" is not a key of ${section} (${allowed.join(', ')})`)
      }
    }
  }

  for (const fence of fencesOf(text)) {
    if (fence.lang !== 'yaml') continue
    const keys = topLevelKeys(fence.body)
    const marker = markerOf(fence.body)
    const where = `${GUIDE}:${String(fence.startLine)}`
    if (marker === null) {
      if (mentionsConfigKey(keys, schema)) {
        problems.push(
          `${where}: the config fence has no marker — add "${DOCUMENT_MARKER}" or "${FRAGMENT_MARKER} <section>" so the schema can be checked`,
        )
      }
      continue
    }
    if (marker.kind === 'document') checkDocument(where, keys)
    else checkFragment(where, keys, marker.section ?? '')
  }

  for (const heredoc of configHeredocs(text)) {
    const where = `${GUIDE}:${String(heredoc.startLine)} (${heredoc.target})`
    checkDocument(where, topLevelKeys(heredoc.body))
  }
}

// ---------------------------------------------------------------------------
// 3. The verify:all chain
// ---------------------------------------------------------------------------

/** The markers that delimit the chain list in `AGENTS.md`. */
export const CHAIN_START = '<!-- verify:all-chain:start -->'
export const CHAIN_END = '<!-- verify:all-chain:end -->'

/** The step names of a `verify:all` chain. */
export function chainStepsOf(script: string): string[] {
  const steps: string[] = []
  for (const part of script.split('&&')) {
    const match = /(?:bun|pnpm|npm)\s+run\s+([\w:.-]+)/.exec(part.trim())
    if (match !== null) steps.push(match[1]!)
  }
  return steps
}

/**
 * Check that `AGENTS.md` lists the chain `package.json` runs.
 * @param files - repo-relative path to file text.
 * @param problems - the accumulator.
 */
export function checkVerifyAllChain(
  files: ReadonlyMap<string, string>,
  problems: string[],
): void {
  const manifest = files.get(MANIFEST_SOURCE)
  if (manifest === undefined) {
    problems.push(`${MANIFEST_SOURCE}: missing — the gate chain has no owner`)
    return
  }
  const agents = files.get(AGENTS)
  if (agents === undefined) {
    problems.push(`${AGENTS}: missing — the gate chain has no doc surface`)
    return
  }

  let expected: string[] = []
  try {
    const parsed = JSON.parse(manifest) as { scripts?: Record<string, string> }
    const script = parsed.scripts?.['verify:all']
    if (script === undefined) {
      problems.push(`${MANIFEST_SOURCE}: no "verify:all" script`)
      return
    }
    expected = chainStepsOf(script)
  } catch (error) {
    problems.push(`${MANIFEST_SOURCE}: unreadable — ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  if (expected.length === 0) {
    problems.push(`${MANIFEST_SOURCE}: "verify:all" runs no steps`)
    return
  }

  const start = agents.indexOf(CHAIN_START)
  const end = agents.indexOf(CHAIN_END)
  if (start < 0 || end < 0 || end < start) {
    problems.push(`${AGENTS}: no chain list — wrap the step list in ${CHAIN_START} … ${CHAIN_END}`)
    return
  }
  const block = agents.slice(start + CHAIN_START.length, end)
  const listed = [...block.matchAll(/`([\w:.-]+)`/g)].map(match => match[1]!)

  if (listed.length !== expected.length) {
    problems.push(
      `${AGENTS}: the chain list has ${String(listed.length)} steps, the chain in ${MANIFEST_SOURCE} has ${String(expected.length)}`,
    )
  }
  const missing = expected.filter(step => !listed.includes(step))
  const extra = listed.filter(step => !expected.includes(step))
  for (const step of missing) problems.push(`${AGENTS}: the chain list is missing "${step}"`)
  for (const step of extra) problems.push(`${AGENTS}: the chain list names "${step}", which the chain does not run`)
  if (missing.length === 0 && extra.length === 0 && listed.join(' ') !== expected.join(' ')) {
    problems.push(`${AGENTS}: the chain list is in a different order than the chain in ${MANIFEST_SOURCE}`)
  }
}

// ---------------------------------------------------------------------------
// 4. The command surface
// ---------------------------------------------------------------------------

/** One command of the surface: a verb and, when it has one, a subcommand. */
export interface CommandToken {
  readonly verb: string
  readonly sub?: string
}

/** The key of a command token. */
export function tokenKey(token: CommandToken): string {
  return token.sub === undefined ? token.verb : `${token.verb}:${token.sub}`
}

/** A command name: a lowercase word, optionally with digits and dashes. */
const COMMAND_NAME = /^[a-z][a-z0-9-]*$/

/**
 * The commands a block of `aifudogs …` lines declares.
 *
 * A verb that the shipped help gives a subcommand to is a **family**; only a
 * family verb may name a subcommand. That distinction is what lets a
 * descriptive list (`aifudogs admin   serve + open the console`) be read
 * without mistaking the description for a subcommand.
 * @param lines - the lines to read.
 * @param families - the verbs that take a subcommand.
 * @returns the tokens, one per declared command.
 */
export function commandsOf(lines: readonly string[], families: ReadonlySet<string>): CommandToken[] {
  const tokens: CommandToken[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('aifudogs ')) continue
    const rest = trimmed.slice('aifudogs '.length).trim()
    if (rest === '') continue
    const parts = rest.split(/\s+/)
    const verb = parts[0] ?? ''
    if (!COMMAND_NAME.test(verb)) continue
    if (!families.has(verb)) {
      tokens.push({ verb })
      continue
    }
    const head = parts[1] ?? ''
    let named = 0
    for (const sub of head.split('|')) {
      const name = sub.trim()
      if (!COMMAND_NAME.test(name)) continue
      tokens.push({ verb, sub: name })
      named += 1
    }
    // A family the line names without a subcommand (`aifudogs keys <cmd>`)
    // still declares the family.
    if (named === 0) tokens.push({ verb })
  }
  return tokens
}

/**
 * The verbs the shipped help gives a subcommand to.
 *
 * The help is the owner, so the families come from it: a verb whose line
 * names a command after it is a family. A verb whose line starts with a flag
 * (`serve`, `doctor`, `vendor`, `version`, `admin`) is not.
 * @param lines - the help lines.
 * @returns the family verbs.
 */
export function helpFamiliesOf(lines: readonly string[]): Set<string> {
  const families = new Set<string>()
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('aifudogs ')) continue
    const parts = trimmed.slice('aifudogs '.length).trim().split(/\s+/)
    const verb = parts[0] ?? ''
    if (!COMMAND_NAME.test(verb)) continue
    const head = parts[1] ?? ''
    for (const sub of head.split('|')) {
      if (COMMAND_NAME.test(sub.trim())) {
        families.add(verb)
        break
      }
    }
  }
  return families
}

/** The shipped help text. */
export function parseHelpText(source: string): string | null {
  const match = /'cli\.help':\s*`([\s\S]*?)`,\n/.exec(source)
  return match === null ? null : (match[1] ?? '')
}

/** The fence that follows a heading. */
export function fenceAfterHeading(text: string, heading: string): Fence | null {
  const index = text.indexOf(heading)
  if (index < 0) return null
  const rest = text.slice(index + heading.length)
  const fences = fencesOf(rest)
  return fences.length > 0 ? (fences[0] ?? null) : null
}

/**
 * Check the command surface: the help text owns it and the guide's reference
 * must list exactly the same commands.
 * @param files - repo-relative path to file text.
 * @param problems - the accumulator.
 */
export function checkCommandSurface(
  files: ReadonlyMap<string, string>,
  problems: string[],
): void {
  const help = files.get(HELP_SOURCE)
  if (help === undefined) {
    problems.push(`${HELP_SOURCE}: missing — the command surface has no owner`)
    return
  }
  const helpText = parseHelpText(help)
  if (helpText === null) {
    problems.push(`${HELP_SOURCE}: no "cli.help" text — the command surface has no owner`)
    return
  }
  const helpLines = helpText.split('\n')
  const families = helpFamiliesOf(helpLines)
  const shipped = new Set(commandsOf(helpLines, families).map(tokenKey))

  const guide = files.get(GUIDE)
  if (guide === undefined) {
    problems.push(`${GUIDE}: missing — the command surface has no doc surface`)
    return
  }
  const reference = fenceAfterHeading(guide, GUIDE_REFERENCE_HEADING)
  if (reference === null) {
    problems.push(`${GUIDE}: no fence under "${GUIDE_REFERENCE_HEADING}"`)
  } else {
    const listed = new Set(commandsOf(reference.body, families).map(tokenKey))
    for (const key of shipped) {
      if (!listed.has(key)) problems.push(`${GUIDE}: the CLI reference does not list "${key}"`)
    }
    for (const key of listed) {
      if (!shipped.has(key)) problems.push(`${GUIDE}: the CLI reference lists "${key}", which the shipped help does not`)
    }
  }

}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

export interface DocSurfaceResult {
  /** Every problem found; empty means the gate holds. */
  readonly problems: string[]
  /** How many surfaces were checked. */
  readonly checks: number
}

/**
 * Run every doc-surface check.
 * @param files - repo-relative path to file text; a missing file is read from
 *   disk so the gate can run from the repository.
 * @returns the problems.
 */
export function checkDocSurfaces(files: ReadonlyMap<string, string>): DocSurfaceResult {
  const problems: string[] = []
  let checks = 0

  const configSource = files.get(CONFIG_SOURCE)
  if (configSource === undefined) {
    problems.push(`${CONFIG_SOURCE}: missing — the config surface has no owner`)
  } else {
    const schema = parseConfigSchema(configSource)
    if (schema === null) {
      problems.push(`${CONFIG_SOURCE}: the config schema could not be read`)
    } else {
      checks += 1
      checkDefaultConfigPath(files, schema, problems)
      checks += 1
      checkConfigFences(files, schema, problems)
    }
  }

  checks += 1
  checkVerifyAllChain(files, problems)
  checks += 1
  checkCommandSurface(files, problems)

  return { problems, checks }
}

/** Read the files the gate reads, from disk. */
function readAll(): Map<string, string> {
  const files = new Map<string, string>()
  for (const file of [
    CONFIG_SOURCE,
    MANIFEST_SOURCE,
    HELP_SOURCE,
    GUIDE,
    AGENTS,
  ]) {
    const absolute = join(root, file)
    if (!existsSync(absolute)) continue
    files.set(file, readFileSync(absolute, 'utf8'))
  }
  return files
}

function main(): void {
  const result = checkDocSurfaces(readAll())
  for (const problem of result.problems) console.error(`  - ${problem}`)
  if (result.problems.length > 0) {
    console.error(`✗ the doc-surface gate failed (${String(result.problems.length)} problem(s)):`)
    process.exit(1)
  }
  console.log(`✓ the doc-surface gate holds (${String(result.checks)} surfaces checked)`)
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
