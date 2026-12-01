// SPDX-License-Identifier: Apache-2.0
/**
 * one home for the console gate numbers (decision §9 Q2 / option b).
 *
 * `config.ts` resolves the four knobs from the deployment, `gateway.config.yaml`
 * overlays them, and `observability.ts` sizes the rolling window the data plane
 * reports. The SPA ships **no** numbers: before the settings answer arrives it
 * renders `not_configured`. This gate reads all four homes and fails on drift —
 * deep tuple equality, never a tolerance — so a changed default or a resurgent
 * literal in `gates.ts` cannot colour the same gate line twice.
 *
 * Kept dependency-free and with exported helpers so a spec can feed drifted
 * sources through it and prove the check fails (fail-on-drift).
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(import.meta.url), '../..')

/** The four knobs, in wire order. */
export interface GateDefaults {
  readonly windowSeconds: number
  readonly basis: 'fault' | 'refusal'
  readonly healthyMax: number
  readonly watchMax: number
  readonly minSamples: number
}

/** The tuple the four homes are compared as. */
export function gateTuple(defaults: GateDefaults): readonly [number, string, number, number, number] {
  return [defaults.windowSeconds, defaults.basis, defaults.healthyMax, defaults.watchMax, defaults.minSamples]
}

/** Strip comments so numbers in prose cannot be mistaken for defaults. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function numberAfter(pattern: RegExp, source: string, label: string): number {
  const match = pattern.exec(source)
  if (match?.[1] === undefined) throw new Error(`no ${label} default found`)
  const value = Number(match[1])
  if (!Number.isFinite(value)) throw new Error(`unusable ${label} default: ${match[1]}`)
  return value
}

/** The resolver's `??` fallbacks in `config.ts` — the one numeric home. */
export function configGateDefaultsOf(source: string): GateDefaults {
  const code = stripComments(source)
  const basis = /gates\.basis\s*\?\?\s*'(fault|refusal)'/.exec(code)?.[1]
  if (basis !== 'fault' && basis !== 'refusal') throw new Error('no consoleGatesOf basis default found')
  return {
    windowSeconds: numberAfter(/gates\.windowSeconds\s*\?\?\s*(\d+)/, code, 'config windowSeconds'),
    basis,
    healthyMax: numberAfter(/gates\.thresholds\?\.healthyMax\s*\?\?\s*([\d.]+)/, code, 'config healthyMax'),
    watchMax: numberAfter(/gates\.thresholds\?\.watchMax\s*\?\?\s*([\d.]+)/, code, 'config watchMax'),
    minSamples: numberAfter(/gates\.minSamples\s*\?\?\s*(\d+)/, code, 'config minSamples'),
  }
}

/** The shipped overlay under `console.gates:` in `gateway.config.yaml`. */
function yamlBlockOf(source: string, key: string): { readonly text: string; readonly indent: number } {
  const lines = source.split(/\r?\n/)
  const start = lines.findIndex(line => new RegExp(`^(\\s*)${key}:\\s*$`).test(line))
  if (start < 0) throw new Error(`no ${key}: block in gateway.config.yaml`)
  const indent = /^(\s*)/.exec(lines[start]!)?.[1]?.length ?? 0
  const block: string[] = []
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.trim() === '') continue
    const lineIndent = /^(\s*)/.exec(line)?.[1]?.length ?? 0
    if (lineIndent <= indent) break
    block.push(line)
  }
  return { text: block.join('\n'), indent }
}

export function yamlGateDefaultsOf(source: string): GateDefaults {
  const { text } = yamlBlockOf(source, 'console')
  const basis = /^\s*basis:\s*(fault|refusal)\s*$/m.exec(text)?.[1]
  if (basis !== 'fault' && basis !== 'refusal') throw new Error('no YAML basis default found')
  return {
    windowSeconds: numberAfter(/^\s*windowSeconds:\s*(\d+)\s*$/m, text, 'YAML windowSeconds'),
    basis,
    healthyMax: numberAfter(/^\s*healthyMax:\s*([\d.]+)\s*$/m, text, 'YAML healthyMax'),
    watchMax: numberAfter(/^\s*watchMax:\s*([\d.]+)\s*$/m, text, 'YAML watchMax'),
    minSamples: numberAfter(/^\s*minSamples:\s*(\d+)\s*$/m, text, 'YAML minSamples'),
  }
}

/** The data-plane rolling window's fallback (the only number it owns). */
export function observabilityWindowOf(source: string): number {
  return numberAfter(/options\.windowSeconds\s*\?\?\s*(\d+)/, stripComments(source), 'observability windowSeconds')
}

/** The SPA must own no default numbers at all. */
export function spaDefaultLiteralsOf(source: string): string[] {
  const code = stripComments(source)
  const patterns: readonly [string, RegExp][] = [
    ['DEFAULT_GATE_CONFIG', /\bDEFAULT_GATE_CONFIG\b/],
    ['windowSeconds', /\?\?\s*300\b/],
    ['basis', /basis\s*:\s*['"]fault['"]/],
    ['healthyMax', /healthyMax\s*:\s*0\.1\b/],
    ['watchMax', /watchMax\s*:\s*1\b/],
    ['minSamples', /minSamples\s*:\s*2\b/],
  ]
  return patterns.filter(([, pattern]) => pattern.test(code)).map(([label]) => label)
}

/** The four YAML keys (and the two nested band keys) must not change. */
export function yamlGateKeysOf(source: string): string[] {
  const yaml = yamlGateDefaultsOf(source)
  void yaml // parse first: a missing key must fail before the key set is read.
  const { text, indent } = yamlBlockOf(source, 'console')
  return text.split('\n')
    .map(line => {
      const lineIndent = /^(\s*)/.exec(line)?.[1]?.length ?? 0
      // `console:` → `gates:` is the section wrapper; the four gate fields sit
      // one level below it and the nested band keys two levels below.
      if (lineIndent !== indent + 4 && lineIndent !== indent + 6) return undefined
      return /^\s*(\w+):/.exec(line)?.[1]
    })
    .filter((key): key is string => key !== undefined)
}

/** Every violation, so a single run reports all drifted homes. */
export function verifyConsoleGateDefaults(sources: {
  readonly config: string
  readonly gates: string
  readonly yaml: string
  readonly observability: string
}): string[] {
  const problems: string[] = []
  const read = <T>(label: string, parse: () => T): T | undefined => {
    try {
      return parse()
    } catch (error) {
      problems.push(`${label} could not be parsed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  const config = read('config.ts', () => configGateDefaultsOf(sources.config))
  const yaml = read('config/gateway.config.yaml', () => yamlGateDefaultsOf(sources.yaml))
  const window = read('observability.ts', () => observabilityWindowOf(sources.observability))
  if (config === undefined || yaml === undefined || window === undefined) return problems

  const configTuple = JSON.stringify(gateTuple(config))
  const yamlTuple = JSON.stringify(gateTuple(yaml))
  if (configTuple !== yamlTuple) {
    problems.push(`config.ts ${configTuple} != gateway.config.yaml ${yamlTuple}`)
  }
  if (window !== config.windowSeconds) {
    problems.push(`observability.ts windowSeconds=${String(window)} != config.ts ${String(config.windowSeconds)}`)
  }

  const keys = yamlGateKeysOf(sources.yaml)
  if (JSON.stringify(keys) !== JSON.stringify(['windowSeconds', 'basis', 'thresholds', 'healthyMax', 'watchMax', 'minSamples'])) {
    problems.push(`the four YAML keys changed: ${keys.join(', ')}`)
  }

  const literals = spaDefaultLiteralsOf(sources.gates)
  if (literals.length > 0) {
    problems.push(`console-app/src/lib/gates.ts owns default numbers again: ${literals.join(', ')}`)
  }
  if (!/console\s*:\s*\{\s*gates\s*:\s*consoleGatesOf\(\{\}\)\s*\}/.test(stripComments(sources.config))) {
    problems.push('defaultConfig() no longer derives console.gates from consoleGatesOf({})')
  }
  return problems
}

function main(): void {
  const sources = {
    config: readFileSync(resolve(root, 'packages/cli/src/config.ts'), 'utf8'),
    gates: readFileSync(resolve(root, 'packages/console-app/src/lib/gates.ts'), 'utf8'),
    yaml: readFileSync(resolve(root, 'config/gateway.config.yaml'), 'utf8'),
    observability: readFileSync(resolve(root, 'packages/http/src/observability.ts'), 'utf8'),
  }
  const problems = verifyConsoleGateDefaults(sources)
  if (problems.length > 0) {
    console.error('✗ the console gate defaults drifted:')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`✓ console gate defaults agree across config.ts, gateway.config.yaml and observability.ts (${JSON.stringify(gateTuple(configGateDefaultsOf(sources.config)))})`)
  console.log('✓ console-app/src/lib/gates.ts owns no default numbers')
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main()
