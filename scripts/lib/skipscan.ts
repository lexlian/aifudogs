// SPDX-License-Identifier: Apache-2.0
/**
 * Skip accounting for `verify:skips`.
 *
 * A skipped test is either environment-gated (an integration suite that needs
 * Redis, nginx, a browser or a live model), a capability gap (an
 * implementation genuinely lacks the feature), or a quarantine (a failing or
 * flaky test parked for a short, expiring period). The strategy allows the
 * first two to be permanent — they are registered, not forgiven — and the
 * third only for at most 14 days.
 *
 * This module is pure: it parses source into skip sites and quarantine rows
 * and returns failures, so the gate's logic can be proved to fail on crafted
 * input the way `coverage-gate.spec.ts` proves the coverage arithmetic.
 */

/** The three kinds a skip site can have. */
export type SkipKind = 'environment' | 'capability' | 'quarantine'

/** One skip site found in a test file. */
export interface SkipSite {
  /** Repo-relative path, forward slashes. */
  file: string
  /** The test title as written in source. */
  title: string
  /** 1-based line of the `.skip` call. */
  line: number
  /** The `skipIf(...)` condition text, empty for a plain `.skip`. */
  condition: string
  /** The kind implied by the condition. */
  kind: SkipKind
}

/** One row of `tests/quarantine.tsv`. */
export interface QuarantineRow {
  file: string
  title: string
  kind: SkipKind
  owner: string
  reason: string
  /** `never`, or a `YYYY-MM-DD` expiry for a quarantine. */
  expiry: string
  /** 1-based line in the TSV. */
  line: number
}

/** A failure the gate reports. */
export interface SkipFailure {
  code:
    | 'unregistered'
    | 'stale'
    | 'kindMismatch'
    | 'missingField'
    | 'badExpiry'
    | 'badHeader'
    | 'badRow'
  scope: string
  message: string
}

export const KINDS: readonly SkipKind[] = ['environment', 'capability', 'quarantine']

/**
 * The kind a condition implies. Environment-driven skips reference either
 * `process.env` directly or one of the well-known names the suites derive from
 * the environment; capability skips reference the feature flag the contract
 * tests gate on; anything else must be a time-boxed quarantine.
 */
export function kindOfCondition(condition: string): SkipKind {
  if (condition.length === 0) return 'quarantine'
  if (
    /process\.env/.test(condition) ||
    /\benabled\b/.test(condition) ||
    /redisUrl|available|nativeAvailable|CHROME|CONSOLE_BUILT|\blocal\b/.test(condition)
  ) {
    return 'environment'
  }
  if (/supportsLimits/.test(condition)) return 'capability'
  return 'quarantine'
}

/** Parse the title string starting at an opening quote. */
function extractString(source: string, start: number, quote: "'" | '"'): string | undefined {
  let out = ''
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      out += source[index + 1] ?? ''
      index += 2
      continue
    }
    if (char === quote) return out
    out += char
    index += 1
  }
  return undefined
}

/** Count lines before `offset`. */
function lineAt(source: string, offset: number): number {
  let lines = 1
  for (let index = 0; index < offset && index < source.length; index += 1) {
    if (source[index] === '\n') lines += 1
  }
  return lines
}

/**
 * Find every `it.skip(...)`, `describe.skip(...)`, `it.skipIf(...)` and
 * `describe.skipIf(...)` call in one source string. Parenthesis depth is
 * tracked so a condition like `!nativeAvailable()` is read whole, and only
 * *code* spans are scanned — string literals, template interpolations,
 * comments and regex literals (which can contain quotes, as in
 * `/action="([^"]*)"/`) are skipped so a fixture that merely *quotes* a skip
 * call is not counted as a live skip.
 */
export function findSkips(source: string): Array<Omit<SkipSite, 'file' | 'kind'>> {
  const sites: Array<Omit<SkipSite, 'file' | 'kind'>> = []
  const code = codeRanges(source)
  const pattern = /(it|describe)\.skip(If)?\(/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source)) !== null) {
    if (!code.some(([start, end]) => match!.index >= start && match!.index < end)) continue
    const hasIf = match[2] === 'If'
    const afterOpen = pattern.lastIndex
    let condition = ''
    let titleStart: number

    if (hasIf) {
      let depth = 1
      let index = afterOpen
      for (; index < source.length; index += 1) {
        const char = source[index]
        if (char === '(') depth += 1
        else if (char === ')') {
          depth -= 1
          if (depth === 0) break
        }
      }
      if (index >= source.length) continue
      condition = source.slice(afterOpen, index).trim()
      let next = index + 1
      while (next < source.length && /\s/.test(source[next])) next += 1
      if (source[next] !== '(') continue
      titleStart = titleQuote(source, next + 1)
    } else {
      // `it.skip('title', ...)` — the title follows directly.
      titleStart = titleQuote(source, afterOpen)
    }

    const quote = source[titleStart]
    if (quote !== "'" && quote !== '"') continue
    const title = extractString(source, titleStart, quote)
    if (title === undefined) continue
    sites.push({ title, line: lineAt(source, match.index), condition })
  }
  return sites
}

/** The offset of the title's opening quote after the call's `(`, skipping whitespace. */
function titleQuote(source: string, start: number): number {
  let index = start
  while (index < source.length && /\s/.test(source[index])) index += 1
  return index
}

/** The spans of a file that are real code, not string/comment/regex content. */
function codeRanges(source: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let codeFrom = 0
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '/') {
      ranges.push([codeFrom, index])
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end + 1
      codeFrom = index
      continue
    }
    if (char === '/' && next === '*') {
      ranges.push([codeFrom, index])
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      codeFrom = index
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      ranges.push([codeFrom, index])
      index = skipString(source, index)
      codeFrom = index
      continue
    }
    if (char === '/' && isRegexStart(source, index)) {
      ranges.push([codeFrom, index])
      index = skipRegex(source, index)
      codeFrom = index
      continue
    }
    index += 1
  }
  ranges.push([codeFrom, source.length])
  return ranges
}

/** A `/` begins a regex literal when the previous significant token cannot end a value. */
function isRegexStart(source: string, index: number): boolean {
  const valueEnd = new Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_$)]}'\"`+-.")
  let cursor = index - 1
  while (cursor >= 0 && /\s/.test(source[cursor])) cursor -= 1
  if (cursor < 0) return true
  return !valueEnd.has(source[cursor])
}

/** Skip a regex literal (handling `\` escapes and `[...]` classes) and return the next offset. */
function skipRegex(source: string, start: number): number {
  let index = start + 1
  let inClass = false
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '\n') return index + 1 // unterminated — stop at the line end
    if (char === '[') inClass = true
    else if (char === ']') inClass = false
    else if (char === '/' && !inClass) return index + 1
    index += 1
  }
  return source.length
}

/** Skip a string literal (handling escapes and template `${}`) and return the next offset. */
function skipString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (quote === '`' && char === '$' && source[index + 1] === '{') {
      index = skipTemplateExpression(source, index + 2)
      continue
    }
    if (char === quote) return index + 1
    index += 1
  }
  return source.length
}

/** Skip a `${ ... }` template expression (handling nested braces and strings). */
function skipTemplateExpression(source: string, start: number): number {
  let depth = 1
  let index = start
  while (index < source.length) {
    const char = source[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return index + 1
    } else if (char === "'" || char === '"' || char === '`') {
      index = skipString(source, index)
      continue
    }
    index += 1
  }
  return source.length
}

/** Parse `tests/quarantine.tsv` into rows, reporting structural problems. */
export function parseQuarantine(text: string): { rows: QuarantineRow[]; failures: SkipFailure[] } {
  const rows: QuarantineRow[] = []
  const failures: SkipFailure[] = []
  let lineNumber = 0
  let headerSeen = false
  for (const raw of text.split('\n')) {
    lineNumber += 1
    const line = raw.trimEnd()
    if (line.trim() === '' || line.startsWith('#')) continue
    const cells = line.split('\t')
    if (!headerSeen) {
      const expected = ['file', 'title', 'kind', 'owner', 'reason', 'expiry']
      if (cells.join('\t') !== expected.join('\t')) {
        failures.push({ code: 'badHeader', scope: 'tests/quarantine.tsv', message: `line ${lineNumber}: header must be ${expected.join(' | ')}` })
      }
      headerSeen = true
      continue
    }
    if (cells.length !== 6) {
      failures.push({ code: 'badRow', scope: 'tests/quarantine.tsv', message: `line ${lineNumber}: expected 6 tab-separated cells, got ${cells.length}` })
      continue
    }
    const [file, title, kind, owner, reason, expiry] = cells
    if (!KINDS.includes(kind as SkipKind)) {
      failures.push({ code: 'badRow', scope: 'tests/quarantine.tsv', message: `line ${lineNumber}: unknown kind "${kind}"` })
    }
    if (file === '' || title === '') {
      failures.push({ code: 'badRow', scope: 'tests/quarantine.tsv', message: `line ${lineNumber}: file and title are required` })
    }
    rows.push({ file, title, kind: kind as SkipKind, owner, reason, expiry, line: lineNumber })
  }
  if (!headerSeen) {
    failures.push({ code: 'badHeader', scope: 'tests/quarantine.tsv', message: 'file is empty or has no header row' })
  }
  return { rows, failures }
}

/** Match a quarantine row to a site by `file | title`. */
export function siteKey(file: string, title: string): string {
  return `${file}\t${title}`
}

/** Days between two `YYYY-MM-DD` strings. */
export function daysUntil(expiry: string, today: string): number {
  const expiryMs = Date.parse(`${expiry}T00:00:00.000Z`)
  const todayMs = Date.parse(`${today}T00:00:00.000Z`)
  return Math.round((expiryMs - todayMs) / 86_400_000)
}

/** The full check: sites against rows, including expiry and kind agreement. */
export function checkSkips(
  sites: SkipSite[],
  rows: QuarantineRow[],
  today: string,
): { failures: SkipFailure[]; summary: { sites: number; registered: number; quarantined: number } } {
  const failures: SkipFailure[] = []
  const byKey = new Map(rows.map(row => [siteKey(row.file, row.title), row]))
  const used = new Set<string>()
  let quarantined = 0

  for (const site of sites) {
    const key = siteKey(site.file, site.title)
    const row = byKey.get(key)
    if (row === undefined) {
      failures.push({
        code: 'unregistered',
        scope: key,
        message: `${site.file}:${site.line} "${site.title}" has no row in tests/quarantine.tsv`,
      })
      continue
    }
    used.add(key)
    if (row.kind !== site.kind) {
      failures.push({
        code: 'kindMismatch',
        scope: key,
        message: `${site.file}:${site.line} is ${site.kind} (condition "${site.condition}") but the register says ${row.kind}`,
      })
    }
    if (row.owner.trim() === '' || row.reason.trim() === '') {
      failures.push({ code: 'missingField', scope: key, message: `row for ${key} must carry owner and reason` })
    }
    if (row.kind === 'quarantine') {
      quarantined += 1
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.expiry)) {
        failures.push({ code: 'badExpiry', scope: key, message: `quarantine expiry must be YYYY-MM-DD, got "${row.expiry}"` })
      } else {
        const days = daysUntil(row.expiry, today)
        if (days < 0) failures.push({ code: 'badExpiry', scope: key, message: `quarantine expired ${-days} day(s) ago on ${row.expiry}` })
        else if (days > 14) failures.push({ code: 'badExpiry', scope: key, message: `quarantine expiry ${row.expiry} is ${days} days out — the strategy allows at most 14` })
      }
    } else if (row.expiry !== 'never') {
      failures.push({ code: 'badExpiry', scope: key, message: `a ${row.kind} skip is permanent and must have expiry "never", got "${row.expiry}"` })
    }
  }

  for (const row of rows) {
    if (!used.has(siteKey(row.file, row.title))) {
      failures.push({ code: 'stale', scope: siteKey(row.file, row.title), message: `row names "${row.title}" but no live skip matches it` })
    }
  }

  return {
    failures,
    summary: { sites: sites.length, registered: used.size, quarantined },
  }
}
