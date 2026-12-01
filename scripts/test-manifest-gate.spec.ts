// SPDX-License-Identifier: Apache-2.0
/**
 * The manifest-gate arithmetic, proved independently of the register the gate
 * reads. The failure cases exist because a gate nobody has seen fail is a gate
 * that may be a no-op (a gate nobody has seen fail may be a no-op).
 */

import { describe, expect, it } from 'vitest'
import {
  checkManifest,
  fileNamesTest,
  parseManifest,
  prerequisiteFlags,
  type ManifestRow,
} from './lib/testman.ts'

const row = (overrides: Partial<ManifestRow>): ManifestRow => ({
  obligationId: '01-G',
  source: 'packages/provider/README.md',
  level: 'L0',
  testFile: 'packages/provider/tests/hostile-boundary.spec.ts',
  testName: 'the SSE scanner at the hostile boundary',
  risk: 'P0',
  prerequisites: 'none',
  ciJob: 'workspace',
  status: 'W1',
  line: 2,
  ...overrides,
})

const files = new Map<string, string>([
  ['packages/provider/tests/hostile-boundary.spec.ts', 'it(\'the SSE scanner at the hostile boundary\', () => {})'],
])
const workflows = new Map<string, Set<string>>([['workspace', new Set(['AIFUDOGS_L7_E2E'])]])

describe('the parse', () => {
  it('rejects a wrong header loudly', () => {
    const { failures } = parseManifest('obligation_id\tbroken\n')
    expect(failures.some(failure => failure.code === 'badHeader')).toBe(true)
  })

  it('rejects an unknown level, risk, status and ci_job', () => {
    const text = ['obligation_id\tsource\tlevel\ttest_file\ttest_name\trisk\tprerequisites\tci_job\tstatus',
      'X-01\tpackages/provider/README.md\tL9\tf\tn\tP9\tnone\twat\tW9'].join('\n')
    const { failures } = parseManifest(text)
    for (const code of ['badLevel', 'badRisk', 'badStatus', 'badCiJob']) {
      expect(failures.some(failure => failure.code === code)).toBe(true)
    }
  })
})

describe('the extraction', () => {
  it('pulls flag names out of a prerequisites cell', () => {
    expect(prerequisiteFlags('AIFUDOGS_L7_E2E=1, nginx, Redis')).toEqual(['AIFUDOGS_L7_E2E'])
    expect(prerequisiteFlags('none')).toEqual([])
  })
})

describe('the live-test check', () => {
  it('passes a row whose test file exists and names the test', () => {
    const { failures } = checkManifest([row({})], files, workflows, '')
    expect(failures).toEqual([])
  })

  it('fails a row whose test file is missing', () => {
    const { failures } = checkManifest([row({ testFile: 'packages/core/tests/missing.spec.ts' })], files, workflows, '')
    expect(failures.some(failure => failure.code === 'missingTestFile')).toBe(true)
  })

  it('fails a row that names a test the file does not have', () => {
    const { failures } = checkManifest([row({ testName: 'something else entirely' })], files, workflows, '')
    expect(failures.some(failure => failure.code === 'missingTestName')).toBe(true)
  })

  it('allows a deferred row to be an honest stub', () => {
    const { failures } = checkManifest([row({ status: 'deferred', testFile: '—', testName: '—' })], files, workflows, '')
    expect(failures).toEqual([])
  })

  it('fails a non-deferred row that is a stub', () => {
    const { failures } = checkManifest([row({ testFile: '—', testName: '—' })], files, workflows, '')
    expect(failures.some(failure => failure.code === 'stubNotDeferred')).toBe(true)
  })

  it('matches a test name inside quotes only', () => {
    expect(fileNamesTest('it(\'the real name\', () => {})', 'the real name')).toBe(true)
    expect(fileNamesTest('// a comment mentions "the real name" here', 'the real name')).toBe(false)
  })
})

describe('the prerequisite ↔ CI check', () => {
  it('fails a flag the named job does not set', () => {
    const { failures } = checkManifest(
      [row({ prerequisites: 'AIFUDOGS_L7_E2E=1', ciJob: 'workspace' })],
      files, new Map([['workspace', new Set()]]), '',
    )
    expect(failures.some(failure => failure.code === 'flagNotSet')).toBe(true)
  })

  it('fails a row that names a CI job which does not exist', () => {
    const { failures } = checkManifest([row({ ciJob: 'nightly' })], files, workflows, '')
    expect(failures.some(failure => failure.code === 'ciJobMissing')).toBe(true)
  })

  it('accepts a flag the named job sets', () => {
    const { failures } = checkManifest(
      [row({ prerequisites: 'AIFUDOGS_L7_E2E=1', ciJob: 'workspace' })],
      files, workflows, '',
    )
    expect(failures).toEqual([])
  })

  it('fails a flag-requiring row with ci_job none unless it is local-only in the environments doc', () => {
    const bad = checkManifest([row({ prerequisites: 'AIFUDOGS_LOAD_E2E=1', ciJob: 'none' })], files, workflows, '')
    expect(bad.failures.some(failure => failure.code === 'flagWithoutJob')).toBe(true)
    const documented = checkManifest(
      [row({ testFile: 'tests/integration/load-omlx.spec.ts', prerequisites: 'AIFUDOGS_LOAD_E2E=1', ciJob: 'none' })],
      files, workflows, '| `tests/integration/load-omlx.spec.ts` | L5 | **local-only — by design** |',
    )
    expect(documented.failures.some(failure => failure.code === 'flagWithoutJob')).toBe(false)
  })
})

describe('the register integrity', () => {
  it('fails a duplicated obligation id', () => {
    const { failures } = checkManifest([row({}), row({ line: 3 })], files, workflows, '')
    expect(failures.some(failure => failure.code === 'duplicateId')).toBe(true)
  })
})
