// SPDX-License-Identifier: Apache-2.0
/**
 * Requirement/risk coverage for `verify:test-manifest`.
 *
 * `tests/manifest.tsv` is the register of test obligations. This module checks
 * it in both directions: every row names a live test (or is explicitly
 * deferred), and every prerequisite flag is actually set by the CI job the
 * row names. Like `skipscan.ts`, the logic is pure so the gate can be proved
 * to fail on crafted input.
 */

/** One row of `tests/manifest.tsv`. */
export interface ManifestRow {
  obligationId: string
  source: string
  level: string
  testFile: string
  testName: string
  risk: string
  prerequisites: string
  ciJob: string
  status: string
  /** 1-based line in the TSV. */
  line: number
}

/** A failure the gate reports. */
export interface ManifestFailure {
  code:
    | 'badHeader'
    | 'badRow'
    | 'badLevel'
    | 'badRisk'
    | 'badStatus'
    | 'badCiJob'
    | 'stubNotDeferred'
    | 'missingTestFile'
    | 'missingTestName'
    | 'ciJobMissing'
    | 'flagNotSet'
    | 'flagWithoutJob'
    | 'duplicateId'
  scope: string
  message: string
}

export const LEVELS = new Set(['L0', 'L1', 'L2', 'L3', 'L4', 'L5'])
export const RISKS = new Set(['P0', 'P1', 'P2'])
export const STATUSES = new Set(['W1', 'W2', 'W3', 'W4', 'deferred', 'closed'])
export const CI_JOBS = new Set(['workspace', 'nightly', 'container', 'none'])

/** The flag names a row's prerequisites require (`AIFUDOGS_L7_E2E=1`, `REDIS_URL`, …). */
export function prerequisiteFlags(prerequisites: string): string[] {
  if (prerequisites === 'none' || prerequisites === '—') return []
  return [...new Set(Array.from(prerequisites.matchAll(/([A-Z][A-Z0-9_]+)/g), match => match[1]))]
}

/** Parse the TSV into rows, reporting structural problems. */
export function parseManifest(text: string): { rows: ManifestRow[]; failures: ManifestFailure[] } {
  const rows: ManifestRow[] = []
  const failures: ManifestFailure[] = []
  let lineNumber = 0
  let headerSeen = false
  const expectedHeader = 'obligation_id\tsource\tlevel\ttest_file\ttest_name\trisk\tprerequisites\tci_job\tstatus'
  for (const raw of text.split('\n')) {
    lineNumber += 1
    const line = raw.trimEnd()
    if (line.trim() === '' || line.startsWith('#')) continue
    const cells = line.split('\t')
    if (!headerSeen) {
      if (line !== expectedHeader) {
        failures.push({ code: 'badHeader', scope: 'tests/manifest.tsv', message: `line ${lineNumber}: header must be ${expectedHeader.replaceAll('\t', '|')}` })
      }
      headerSeen = true
      continue
    }
    if (cells.length !== 9) {
      failures.push({ code: 'badRow', scope: 'tests/manifest.tsv', message: `line ${lineNumber}: expected 9 tab-separated cells, got ${cells.length}` })
      continue
    }
    const [obligationId, source, level, testFile, testName, risk, prerequisites, ciJob, status] = cells
    if (!LEVELS.has(level)) failures.push({ code: 'badLevel', scope: obligationId, message: `line ${lineNumber}: unknown level "${level}"` })
    if (!RISKS.has(risk)) failures.push({ code: 'badRisk', scope: obligationId, message: `line ${lineNumber}: unknown risk "${risk}"` })
    if (!STATUSES.has(status)) failures.push({ code: 'badStatus', scope: obligationId, message: `line ${lineNumber}: unknown status "${status}"` })
    if (!CI_JOBS.has(ciJob)) failures.push({ code: 'badCiJob', scope: obligationId, message: `line ${lineNumber}: unknown ci_job "${ciJob}"` })
    if (obligationId === '') failures.push({ code: 'badRow', scope: 'tests/manifest.tsv', message: `line ${lineNumber}: obligation_id is required` })
    rows.push({ obligationId, source, level, testFile, testName, risk, prerequisites, ciJob, status, line: lineNumber })
  }
  if (!headerSeen) {
    failures.push({ code: 'badHeader', scope: 'tests/manifest.tsv', message: 'file is empty or has no header row' })
  }
  return { rows, failures }
}

/** Whether the test name appears as the title of a live `it`/`describe`/`test` call. */
export function fileNamesTest(content: string, testName: string): boolean {
  const escaped = testName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // The name must be quoted in a call context — `it('name'`, `describe.skip('name'`,
  // `it.skipIf(cond)('name'`, `test.each([...])('name'` — never in a comment or prose.
  return new RegExp(`(it|describe|test)(\\.\\w+)?\\s*\\([^)]*\\)?\\s*\\(?['"]${escaped}['"]`).test(content)
}

/**
 * The full check.
 *
 * @param rows the parsed manifest rows
 * @param testFiles test_file path → source, for files that exist on disk
 * @param workflows job name → the environment flags the job sets
 * @param environmentsDoc the local-only suite register, used to recognise
 *   suites that are deliberately local-only
 */
export function checkManifest(
  rows: ManifestRow[],
  testFiles: Map<string, string>,
  workflows: Map<string, Set<string>>,
  environmentsDoc: string,
): {
  failures: ManifestFailure[]
  warnings: string[]
  summary: { rows: number; live: number; deferred: number }
} {
  const failures: ManifestFailure[] = []
  const warnings: string[] = []
  const seenIds = new Set<string>()
  let live = 0
  let deferred = 0

  for (const row of rows) {
    const scope = row.obligationId
    if (seenIds.has(scope)) failures.push({ code: 'duplicateId', scope, message: `obligation ${scope} appears more than once` })
    seenIds.add(scope)

    const isDeferred = row.status === 'deferred'
    const isStub = row.testFile === '' || row.testFile === '—'
    const content = testFiles.get(row.testFile)

    if (isDeferred) {
      deferred += 1
      if (!isStub) {
        if (content === undefined) {
          failures.push({ code: 'missingTestFile', scope, message: `${row.testFile} does not exist` })
        } else if (!fileNamesTest(content, row.testName)) {
          failures.push({ code: 'missingTestName', scope, message: `${row.testFile} has no test named "${row.testName}"` })
        } else {
          live += 1
        }
      }
    } else {
      if (isStub) {
        failures.push({ code: 'stubNotDeferred', scope, message: `${scope} is ${row.status} but names no test file — only a deferred row may be a stub` })
      } else if (content === undefined) {
        failures.push({ code: 'missingTestFile', scope, message: `${row.testFile} does not exist on disk` })
      } else if (!fileNamesTest(content, row.testName)) {
        failures.push({ code: 'missingTestName', scope, message: `${row.testFile} has no test named "${row.testName}"` })
      } else {
        live += 1
      }
    }

    // Prerequisite flags must be satisfiable by the named CI job.
    const flags = prerequisiteFlags(row.prerequisites)
    if (row.ciJob === 'none') {
      if (flags.length > 0 && !isDeferred) {
        if (!isLocalOnly(row.testFile, environmentsDoc)) {
          failures.push({
            code: 'flagWithoutJob',
            scope,
            message: `${scope} requires ${flags.join(', ')} but names ci_job none — defer it, or record the suite as local-only in the register`,
          })
        }
      }
      continue
    }
    const jobFlags = workflows.get(row.ciJob)
    if (jobFlags === undefined) {
      failures.push({ code: 'ciJobMissing', scope, message: `${scope} names ci_job "${row.ciJob}" but no workflow job with that name exists` })
    } else {
      for (const flag of flags) {
        if (!jobFlags.has(flag)) {
          failures.push({ code: 'flagNotSet', scope, message: `${scope} requires ${flag} but the "${row.ciJob}" job does not set it` })
        }
      }
    }
  }

  return {
    failures,
    warnings,
    summary: {
      rows: rows.length,
      live,
      deferred,
    },
  }
}

/** Whether the local-only register records the suite as deliberately local-only. */
function isLocalOnly(testFile: string, environmentsDoc: string): boolean {
  const suite = testFile.split('/').pop()
  if (suite === undefined || suite === '') return false
  const line = environmentsDoc.split('\n').find(text => text.includes(suite))
  return line !== undefined && /local-only/.test(line)
}
