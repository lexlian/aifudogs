// SPDX-License-Identifier: Apache-2.0
/**
 * Coverage arithmetic shared by `verify-coverage.ts` (the ratchet) and
 * `verify-coverage-diff.ts` (the patch gate).
 *
 * Why this exists at all rather than Vitest's `coverage.thresholds`: a
 * threshold in the config is an absolute number a developer edits, so nothing
 * stops it being lowered in the same commit that drops the coverage. Here the
 * floors live in a reviewed file, the gate can only *raise* them, and a
 * package that appears in the sources without an entry is a failure rather
 * than a silent omission.
 */

/** The four metrics every report carries. */
export const METRICS = ['lines', 'branches', 'functions', 'statements'] as const

/** One metric. */
export type Metric = (typeof METRICS)[number]

/** A covered/total pair, as `json-summary` writes it. */
export interface Counts {
  total: number
  covered: number
  skipped?: number
}

/** The metrics of one row. */
export type MetricCounts = Record<Metric, Counts>

/** A file measured by the suite. */
export interface FileCoverage extends MetricCounts {
  file: string
  package: string
}

/** The aggregate for one package. */
export interface PackageCoverage extends MetricCounts {
  package: string
  files: FileCoverage[]
}

/** A floor for one row. A missing metric is not gated. */
export type Floor = Partial<Record<Metric, number>>

/** The committed ratchet. */
export interface Thresholds {
  $comment?: string
  packages: Record<string, Floor>
  perFile: Record<string, Record<string, Floor>>
  diff: {
    changed: Floor
    added: Floor
  }
}

/** The shape `coverage-summary.json` writes for one row. */
interface SummaryRow {
  lines: Counts
  branches: Counts
  functions: Counts
  statements: Counts
}

/** A parsed coverage summary. */
export interface Summary {
  total: MetricCounts
  files: FileCoverage[]
}

/**
 * The measured percentage, 0–100 with two decimals. A row with nothing to
 * measure (a type-only module) is complete, not empty — the alternative is a
 * gate that punishes `export type`.
 */
export function percent(counts: Counts): number {
  if (counts.total === 0) return 100
  return Math.round((counts.covered / counts.total) * 10000) / 100
}

/** Sum two count rows. */
function add(left: Counts, right: Counts): Counts {
  return { total: left.total + right.total, covered: left.covered + right.covered }
}

/** Sum the metrics of many rows (a package, or the whole report). */
export function sum(rows: readonly MetricCounts[]): MetricCounts {
  const total: MetricCounts = {
    lines: { total: 0, covered: 0 },
    branches: { total: 0, covered: 0 },
    functions: { total: 0, covered: 0 },
    statements: { total: 0, covered: 0 },
  }
  for (const row of rows) {
    for (const metric of METRICS) total[metric] = add(total[metric], row[metric])
  }
  return total
}

/**
 * The workspace package a measured file belongs to:
 * `packages/<name>/src/…` → `<name>`. Files outside that shape are
 * not ours to gate and yield `undefined`.
 */
export function packageOf(file: string): string | undefined {
  const match = /(?:^|\/)packages\/([^/]+)\/src\//.exec(file)
  return match?.[1]
}

/**
 * The file key used in `perFile` thresholds: repo-relative from the package
 * root, so the ratchet survives a checkout at a different absolute path.
 */
export function fileKey(file: string): string {
  const index = file.indexOf('packages/')
  return index === -1 ? file : file.slice(index)
}

/** Normalise one absolute path to the repo form the thresholds use. */
function normalise(file: string): string {
  const index = file.indexOf('packages/')
  return index === -1 ? file : file.slice(index)
}

/**
 * Parse `coverage-summary.json`. The `total` key is a row, the rest are files;
 * an entry outside `packages/*‌/src` (there should be none, the include
 * glob prevents it) is dropped rather than counted.
 */
export function parseSummary(text: string): Summary {
  const raw = JSON.parse(text) as Record<string, SummaryRow>
  const files: FileCoverage[] = []
  for (const [key, row] of Object.entries(raw)) {
    if (key === 'total') continue
    const file = normalise(key)
    const name = packageOf(file)
    if (name === undefined) continue
    files.push({
      file,
      package: name,
      lines: row.lines,
      branches: row.branches,
      functions: row.functions,
      statements: row.statements,
    })
  }
  const total = raw.total
  return {
    total: total === undefined
      ? sum(files)
      : { lines: total.lines, branches: total.branches, functions: total.functions, statements: total.statements },
    files,
  }
}

/** Group measured files by package, in name order. */
export function byPackage(files: readonly FileCoverage[]): PackageCoverage[] {
  const groups = new Map<string, FileCoverage[]>()
  for (const file of files) {
    const group = groups.get(file.package)
    if (group === undefined) groups.set(file.package, [file])
    else group.push(file)
  }
  return [...groups.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([name, group]) => ({ package: name, files: group, ...sum(group) }))
}

/** A shortfall: what the floor asked for and what was measured. */
export interface Failure {
  scope: string
  metric: Metric
  floor: number
  measured: number
}

/** Compare one row against its floor. */
function compare(scope: string, row: MetricCounts, floor: Floor, failures: Failure[]): void {
  for (const metric of METRICS) {
    const minimum = floor[metric]
    if (minimum === undefined) continue
    const measured = percent(row[metric])
    if (measured < minimum) failures.push({ scope, metric, floor: minimum, measured })
  }
}

/**
 * The ratchet check.
 *
 * A package measured by the suite with no entry in the thresholds file is a
 * failure, not a pass: a new package cannot buy itself a free 0% floor. The
 * same rule applies per file inside a package listed in `perFile`.
 */
export function checkThresholds(
  packages: readonly PackageCoverage[],
  thresholds: Thresholds,
): { failures: Failure[]; unlisted: string[]; unlistedFiles: string[] } {
  const failures: Failure[] = []
  const unlisted: string[] = []
  const unlistedFiles: string[] = []

  for (const entry of packages) {
    const floor = thresholds.packages[entry.package]
    if (floor === undefined) {
      unlisted.push(entry.package)
    } else {
      compare(entry.package, entry, floor, failures)
    }

    const perFile = thresholds.perFile[entry.package]
    if (perFile === undefined) continue
    for (const file of entry.files) {
      const key = fileKey(file.file)
      const fileFloor = perFile[key]
      if (fileFloor === undefined) {
        unlistedFiles.push(key)
        continue
      }
      compare(key, file, fileFloor, failures)
    }
  }

  return { failures, unlisted, unlistedFiles }
}

/**
 * The ratchet value for a measurement.
 *
 * Derived from the **counts**, not the percentage: one outcome of slack
 * (`covered − 1`) expressed as the exact percentage that count represents,
 * rounded *down* to two decimals. The result is therefore always achievable —
 * a measurement at `covered − 1` passes, one at `covered − 2` fails — which a
 * `floor(percent) − 1` cannot promise. On a file with 31 branch outcomes that
 * naive rule produced 92, while the only reachable values were 90.32 (28/31)
 * and 93.55 (29/31): the gate flapped on a single outcome with the code
 * unchanged (`aifudogs-ghy`).
 *
 * Percentages are kept rather than raw counts because they still resist
 * dilution: adding untested code raises `total`, so the same `covered` count
 * scores lower and fails.
 * @param counts - the measured covered/total pair.
 * @returns the floor, as a percentage.
 */
export function ratchetFloor(counts: Counts): number {
  // Nothing to cover means nothing may be left uncovered: if the file later
  // grows an executable line, a 0 floor would let it in untested.
  if (counts.total === 0) return 100
  // One outcome of tolerance absorbs a measurement that flips with test order,
  // but on a tiny denominator that outcome can be the whole file (1/1), so it
  // only applies once it is a small fraction: 1/20 = 5% at the threshold.
  const tolerance = counts.total >= 20 ? 1 : 0
  const target = Math.max(0, counts.covered - tolerance)
  return Math.floor((target / counts.total) * 10_000) / 100
}

/**
 * Raise (or, with `force`, lower) a thresholds object to what was measured.
 * Returns the new object and a human summary of every change; a run with no
 * change is a no-op so a nightly job can call it safely.
 */
export function raise(
  current: Thresholds,
  measured: readonly PackageCoverage[],
  options: { force?: boolean } = {},
): { next: Thresholds; changes: string[] } {
  const next: Thresholds = {
    ...current,
    packages: { ...current.packages },
    perFile: { ...current.perFile },
    diff: current.diff,
  }
  const changes: string[] = []

  for (const entry of measured) {
    const floor: Floor = { ...next.packages[entry.package] }
    for (const metric of METRICS) {
      const value = ratchetFloor(entry[metric])
      const previous = floor[metric]
      if (previous === undefined || value > previous || options.force === true) {
        if (previous !== value) changes.push(`${entry.package} ${metric}: ${previous ?? '—'} → ${value}`)
        floor[metric] = value
      }
    }
    next.packages[entry.package] = floor

    const perFile = next.perFile[entry.package]
    if (perFile === undefined) continue
    const files: Record<string, Floor> = { ...perFile }
    for (const file of entry.files) {
      const key = fileKey(file.file)
      const fileFloor: Floor = { ...files[key] }
      for (const metric of METRICS) {
        const value = ratchetFloor(file[metric])
        const previous = fileFloor[metric]
        if (previous === undefined || value > previous || options.force === true) {
          if (previous !== value) changes.push(`${key} ${metric}: ${previous ?? '—'} → ${value}`)
          fileFloor[metric] = value
        }
      }
      files[key] = fileFloor
    }
    next.perFile[entry.package] = files
  }

  return { next, changes }
}

// ---------------------------------------------------------------------------
// lcov, for the patch gate
// ---------------------------------------------------------------------------

/** One source file's hit data from `lcov.info`. */
export interface LcovFile {
  file: string
  /** line → execution count */
  lines: Map<number, number>
  /** line → executed / total branch outcomes on that line */
  branches: Map<number, { covered: number; total: number }>
}

/**
 * Parse `lcov.info`. Only the records the patch gate needs are kept (`SF`,
 * `DA`, `BRDA`); function records are not, because a changed line is the unit
 * of the question.
 */
export function parseLcov(text: string): Map<string, LcovFile> {
  const files = new Map<string, LcovFile>()
  let current: LcovFile | undefined

  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === 'SF:') continue
    if (line.startsWith('SF:')) {
      current = { file: normalise(line.slice(3)), lines: new Map(), branches: new Map() }
      files.set(current.file, current)
      continue
    }
    if (current === undefined) continue
    if (line === 'end_of_record') {
      current = undefined
      continue
    }
    if (line.startsWith('DA:')) {
      const [number, count] = line.slice(3).split(',')
      const at = Number(number)
      if (Number.isFinite(at)) current.lines.set(at, Number(count ?? 0))
      continue
    }
    if (line.startsWith('BRDA:')) {
      // line,block,branch,taken — `taken` is `-` when the branch never ran.
      const [number, , , taken] = line.slice(5).split(',')
      const at = Number(number)
      if (!Number.isFinite(at)) continue
      const bucket = current.branches.get(at) ?? { covered: 0, total: 0 }
      bucket.total += 1
      if (taken !== undefined && taken !== '-' && Number(taken) > 0) bucket.covered += 1
      current.branches.set(at, bucket)
    }
  }

  return files
}

// ---------------------------------------------------------------------------
// The diff, for the patch gate
// ---------------------------------------------------------------------------

/** The added lines of one changed file. */
export interface DiffFile {
  file: string
  /** Added line numbers in the new file. */
  added: Set<number>
  /** True when the diff creates the file (`--- /dev/null`). */
  created: boolean
}

/**
 * Parse `git diff --unified=0` output into the lines a change adds. The gate
 * asks about the new side of the diff only: an old line that was rewritten is
 * new code even when its text did not change.
 */
export function parseDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let current: DiffFile | undefined
  // `--- /dev/null` precedes the `+++ b/…` of the same file, so the marker is
  // held until the file header arrives — applying it immediately would mark
  // the previous file as created.
  let pendingCreated = false

  for (const line of text.split('\n')) {
    if (line.startsWith('--- ')) {
      pendingCreated = line === '--- /dev/null'
      continue
    }
    if (line.startsWith('+++ b/')) {
      current = { file: line.slice(6), added: new Set(), created: pendingCreated }
      pendingCreated = false
      files.push(current)
      continue
    }
    // `+++ /dev/null` is a deletion; keep parsing the file but record nothing.
    if (line.startsWith('+++ /dev/null')) {
      current = undefined
      pendingCreated = false
      continue
    }
    if (current === undefined) continue

    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk === null) continue
    const start = Number(hunk[1])
    const count = hunk[2] === undefined ? 1 : Number(hunk[2])
    for (let index = 0; index < count; index += 1) current.added.add(start + index)
  }

  return files.filter((file) => file.added.size > 0)
}

/** One file's patch coverage. */
export interface DiffFileResult {
  file: string
  created: boolean
  lines: Counts
  branches: Counts
  /** Added lines with no record because the file is absent from the report. */
  unmeasured: number[]
}

/**
 * Restrict a coverage report to the added lines of a diff.
 *
 * Only *executable* added lines count. A report's `DA` records list statement
 * lines, so a change that adds a comment, a blank line or a type alias must
 * not be asked for a test — counting them is how a diff gate gets a reputation
 * for being unmeetable.
 *
 * The exception is a file the report does not contain at all: that is not a
 * non-executable line, it is a file the suite never measured (a new file, or a
 * run older than the change), and every added line is a gap. Silence there
 * would let a whole new module in at 0%.
 */
export function diffCoverage(
  diff: readonly DiffFile[],
  lcov: ReadonlyMap<string, LcovFile>,
  options: { include?: (file: string) => boolean } = {},
): DiffFileResult[] {
  const results: DiffFileResult[] = []

  for (const file of diff) {
    if (options.include?.(file.file) === false) continue
    const record = lcov.get(file.file)
    const lines: Counts = { total: 0, covered: 0 }
    const branches: Counts = { total: 0, covered: 0 }
    const unmeasured: number[] = []

    if (record === undefined) {
      lines.total = file.added.size
      unmeasured.push(...file.added)
      results.push({ file: file.file, created: file.created, lines, branches, unmeasured })
      continue
    }

    for (const line of file.added) {
      const hits = record.lines.get(line)
      // Not in `DA` → not an executable line (comment, blank, type alias).
      if (hits === undefined) continue
      lines.total += 1
      if (hits > 0) lines.covered += 1
      const branch = record.branches.get(line)
      if (branch !== undefined) {
        branches.total += branch.total
        branches.covered += branch.covered
      }
    }

    results.push({ file: file.file, created: file.created, lines, branches, unmeasured })
  }

  return results
}

/**
 * Gate the patch: a changed file must reach `changed`, a created file
 * `added`. A file with no added executable line (`lines.total === 0`) is not
 * gated — there is nothing to test — but is reported so the run is not silent.
 */
export function checkDiff(
  results: readonly DiffFileResult[],
  floors: Thresholds['diff'],
): { failures: Failure[]; report: DiffFileResult[] } {
  const failures: Failure[] = []
  for (const result of results) {
    if (result.lines.total === 0) continue
    const floor = result.created ? floors.added : floors.changed
    compare(result.file, { lines: result.lines, branches: result.branches, functions: { total: 0, covered: 0 }, statements: { total: 0, covered: 0 } }, floor, failures)
  }
  return { failures, report: [...results] }
}

/**
 * The files the gate measures: first-party TypeScript under a package's `src`,
 * minus the barrels and declaration files the coverage include already skips.
 * Kept in step with `vitest.config.ts` — a divergence here is how a gate
 * starts asking about files nobody measures.
 */
export function isMeasured(file: string): boolean {
  if (!/^packages\/[^/]+\/src\/.*\.ts$/.test(file)) return false
  if (file.startsWith('packages/console-app/')) return false
  if (file.endsWith('/src/index.ts')) return false
  if (file.endsWith('.d.ts')) return false
  return true
}
