// SPDX-License-Identifier: Apache-2.0
/**
 * Pure logic for the exported-symbol reachability gate.
 *
 * V8 function coverage can mark a function covered merely because its module
 * was loaded, so a fully tested export can still be dead on the shipped path
 * (a module's functions are marked covered merely by being imported). The
 * gate asks a deliberately narrow question: does the symbol's name appear in any shipped
 * source file outside `tests/` and outside the re-export barrels? If not, it
 * must be tagged `@internal` at its export or registered with a reason in
 * `tests/reachability-allowlist.tsv`.
 *
 * Zero occurrences is a conservative signal: a symbol used anywhere in shipped
 * source passes. It is a ratchet against *new* dead surface, not a claim that
 * every occurrence is a call on the request path.
 */

/** One export declared by a package barrel. */
export interface ExportRef {
  readonly symbol: string
  readonly internal: boolean
}

/** Parse the named exports of an `index.ts` barrel. */
export function parseExports(source: string): ExportRef[] {
  const exports: ExportRef[] = []
  const seen = new Set<string>()
  for (const match of source.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}/gs)) {
    const block = match[0]
    const start = match.index ?? 0
    // Barrels use multi-line blocks, so look back a few lines and include the
    // rest of the closing line (a trailing `// @internal` counts too).
    const lineEnd = source.indexOf('\n', start)
    const closingLine = source.slice(start, lineEnd === -1 ? undefined : lineEnd)
    const nearby = source.slice(0, start).split('\n').slice(-6).join('\n') + closingLine
    for (const part of match[1]!.split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop()!.trim()
      if (!/^[A-Za-z_$][\w$]*$/.test(name) || seen.has(name)) continue
      seen.add(name)
      exports.push({ symbol: name, internal: /@internal/.test(nearby) })
    }
  }
  return exports
}

/** A shipped source file (already stripped of its barrels and tests). */
export type ShippedSource = string

/**
 * Remove declaration lines so a symbol's own definition cannot count as use.
 *
 * A symbol legitimately used only inside the module that declares it must pass;
 * a symbol whose name appears nowhere but its `export` line is the dead surface
 * this gate is for. The heuristic is deliberately simple and errs toward
 * passing: any remaining textual occurrence counts as a consumer.
 */
export function stripDeclarations(source: string, symbol: string): string {
  const name = symbol.replace(/[$]/g, '\\$')
  const declaration = new RegExp(
    `^\\s*(?:export\\s+)?(?:declare\\s+)?(?:async\\s+)?` +
    `(?:function|const|let|var|class|interface|type|enum|namespace)\\s+${name}\\b.*$`,
  )
  return source.split('\n').filter(line => !declaration.test(line)).join('\n')
}

/** Whether a symbol has any occurrence outside its own declaration. */
export function hasShippedUse(symbol: string, sources: readonly ShippedSource[]): boolean {
  const pattern = new RegExp(`\\b${symbol.replace(/[$]/g, '\\$')}\\b`)
  return sources.some(source => pattern.test(stripDeclarations(source, symbol)))
}

/** The exports with no occurrence in shipped source and no `@internal` tag. */
export function unreachableExports(
  byPackage: ReadonlyMap<string, readonly ExportRef[]>,
  sources: readonly ShippedSource[],
): Array<{ package: string; symbol: string }> {
  const unreachable: Array<{ package: string; symbol: string }> = []
  for (const [pkg, exports] of byPackage) {
    for (const entry of exports) {
      if (entry.internal) continue
      if (!hasShippedUse(entry.symbol, sources)) unreachable.push({ package: pkg, symbol: entry.symbol })
    }
  }
  return unreachable.sort((a, b) => `${a.package}:${a.symbol}`.localeCompare(`${b.package}:${b.symbol}`))
}

/** One registered exception. */
export interface AllowlistRow {
  readonly package: string
  readonly symbol: string
  readonly reason: string
}

/** Parse the tab-separated allowlist, rejecting malformed lines. */
export function parseAllowlist(text: string): { rows: AllowlistRow[]; failures: string[] } {
  const rows: AllowlistRow[] = []
  const failures: string[] = []
  const lines = text.split('\n').filter(line => line.trim().length > 0)
  if (lines.shift() !== 'package\tsymbol\treason') failures.push('allowlist header must be "package\\tsymbol\\treason"')
  for (const [index, line] of lines.entries()) {
    const cells = line.split('\t')
    if (cells.length !== 3 || cells.some(cell => cell.trim().length === 0)) {
      failures.push(`allowlist line ${index + 2} must have package, symbol and reason`)
      continue
    }
    rows.push({ package: cells[0]!, symbol: cells[1]!, reason: cells[2]! })
  }
  return { rows, failures }
}

/** Render the allowlist with a stable header. */
export function renderAllowlist(rows: readonly AllowlistRow[]): string {
  return ['package\tsymbol\treason', ...rows.map(row => `${row.package}\t${row.symbol}\t${row.reason}`)].join('\n') + '\n'
}

/** Compare current unreachable exports with the registered exceptions. */
export function checkReachability(
  unreachable: readonly { package: string; symbol: string }[],
  rows: readonly AllowlistRow[],
): { failures: string[]; summary: { candidates: number; unreachable: number; registered: number } } {
  const registered = new Set(rows.map(row => `${row.package}:${row.symbol}`))
  const failures: string[] = []
  for (const entry of unreachable) {
    const key = `${entry.package}:${entry.symbol}`
    if (!registered.has(key)) failures.push(`${key}: no shipped use — add an @internal tag or register it with a reason`)
  }
  const current = new Set(unreachable.map(entry => `${entry.package}:${entry.symbol}`))
  for (const row of rows) {
    const key = `${row.package}:${row.symbol}`
    if (!current.has(key)) failures.push(`${key}: registered but now reachable — remove the allowlist row`)
  }
  return {
    failures,
    summary: { candidates: 0, unreachable: unreachable.length, registered: rows.length },
  }
}
