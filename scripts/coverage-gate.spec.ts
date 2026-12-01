// SPDX-License-Identifier: Apache-2.0
/**
 * The coverage arithmetic, proved independently of the suite that produces the
 * numbers. Each case states a property the gate depends on; the two "fails"
 * cases exist because a gate nobody has seen fail is a gate that may be a
 * no-op (prove the test can fail).
 */

import { describe, expect, it } from 'vitest'
import {
  byPackage,
  checkDiff,
  checkThresholds,
  diffCoverage,
  fileKey,
  isMeasured,
  packageOf,
  parseDiff,
  parseLcov,
  parseSummary,
  percent,
  raise,
  ratchetFloor,
  type Thresholds,
} from './lib/coverage.ts'

/** The four metrics, at one ratio. */
interface Row {
  lines: { total: number; covered: number }
  branches: { total: number; covered: number }
  functions: { total: number; covered: number }
  statements: { total: number; covered: number }
}

/** One summary row with every metric at the same ratio. */
function row(covered: number, total: number): Row {
  return {
    lines: { total, covered },
    branches: { total, covered },
    functions: { total, covered },
    statements: { total, covered },
  }
}

/** A thresholds object with no floors, to be filled per case. */
function floors(overrides: Partial<Thresholds> = {}): Thresholds {
  return { packages: {}, perFile: {}, diff: { changed: { lines: 90 }, added: { lines: 80 } }, ...overrides }
}

describe('the summary', () => {
  it('treats a row with nothing to measure as complete, not empty', () => {
    expect(percent({ total: 0, covered: 0 })).toBe(100)
    expect(percent({ total: 3, covered: 1 })).toBe(33.33)
  })

  it('drops entries that are not first-party gateway sources', () => {
    const summary = parseSummary(JSON.stringify({
      total: row(1, 2),
      '/repo/packages/core/src/codec.ts': row(4, 5),
      '/repo/vendor/cordis/src/index.ts': row(0, 9),
    }))
    expect(summary.files.map(file => file.file)).toEqual(['packages/core/src/codec.ts'])
    expect(summary.files[0]?.package).toBe('core')
  })

  it('aggregates a package by summing counts, never by averaging percentages', () => {
    const summary = parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(1, 1),
      '/repo/packages/core/src/b.ts': row(0, 9),
    }))
    const [core] = byPackage(summary.files)
    // An average of the two percentages would be 50; the counts say 10.
    expect(percent(core!.lines)).toBe(10)
  })

  it('derives the package and the ratchet key from the path', () => {
    expect(packageOf('/repo/packages/policy/src/rbac.ts')).toBe('policy')
    expect(packageOf('/repo/vendor/cordis/src/index.ts')).toBeUndefined()
    expect(fileKey('/repo/packages/policy/src/rbac.ts')).toBe('packages/policy/src/rbac.ts')
  })
})

describe('the ratchet', () => {
  it('gives one outcome of slack, expressed as an achievable percentage', () => {
    // 29/31 → target 28 → 90.32. The old `floor(percent) - 1` produced 92,
    // which no measurement of this file can equal: 28/31 is 90.32 and 29/31 is
    // 93.55, so the gate flapped on one outcome with the code unchanged.
    expect(ratchetFloor({ total: 31, covered: 29 })).toBe(90.32)
    expect(ratchetFloor({ total: 1, covered: 1 })).toBe(100)
    expect(ratchetFloor({ total: 0, covered: 0 })).toBe(100)
    expect(ratchetFloor({ total: 1000, covered: 1000 })).toBe(99.9)
    expect(ratchetFloor({ total: 19, covered: 19 })).toBe(100)
  })

  it('passes a measurement one outcome below the baseline and fails two', () => {
    const floor = ratchetFloor({ total: 31, covered: 29 })
    expect(percent({ total: 31, covered: 28 })).toBeGreaterThanOrEqual(floor)
    expect(percent({ total: 31, covered: 27 })).toBeLessThan(floor)
  })

  it('fails a package below its floor and names the metric', () => {
    const [core] = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(1, 2),
    })).files)
    const checked = checkThresholds([core!], floors({ packages: { core: { lines: 60 } } }))
    expect(checked.failures).toEqual([{ scope: 'core', metric: 'lines', floor: 60, measured: 50 }])
  })

  it('fails a measured package with no floor instead of granting it zero', () => {
    const [core] = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(1, 2),
    })).files)
    const checked = checkThresholds([core!], floors())
    expect(checked.unlisted).toEqual(['core'])
  })

  it('fails a file inside a gated package with no per-file floor', () => {
    const [core] = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/new.ts': row(1, 1),
    })).files)
    const checked = checkThresholds([core!], floors({
      packages: { core: { lines: 10 } },
      perFile: { core: {} },
    }))
    expect(checked.unlistedFiles).toEqual(['packages/core/src/new.ts'])
  })

  it('passes a package at or above every floor', () => {
    const [core] = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(9, 10),
    })).files)
    const checked = checkThresholds([core!], floors({ packages: { core: { lines: 90, branches: 90 } } }))
    expect(checked.failures).toEqual([])
  })

  it('raises a floor to the new measurement and never lowers one by accident', () => {
    const measured = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(9, 10),
    })).files)
    const raised = raise(floors({ packages: { core: { lines: 50 } } }), measured)
    expect(raised.next.packages.core).toEqual({ lines: 90, branches: 90, functions: 90, statements: 90 })
    expect(raised.changes).toContain('core lines: 50 → 90')

    const dropped = byPackage(parseSummary(JSON.stringify({
      '/repo/packages/core/src/a.ts': row(1, 10),
    })).files)
    const kept = raise(raised.next, dropped)
    expect(kept.next.packages.core?.lines).toBe(90)
    expect(kept.changes).toEqual([])

    const forced = raise(raised.next, dropped, { force: true })
    expect(forced.next.packages.core?.lines).toBe(10)
  })
})

describe('the lcov report', () => {
  const text = [
    'TN:',
    'SF:/repo/packages/core/src/a.ts',
    'DA:1,3',
    'DA:2,0',
    'BRDA:2,0,0,1',
    'BRDA:2,0,1,-',
    'end_of_record',
    'SF:/repo/packages/core/src/b.ts',
    'DA:7,0',
    'end_of_record',
    '',
  ].join('\n')

  it('reads line hits and branch outcomes, treating "-" as never taken', () => {
    const files = parseLcov(text)
    const a = files.get('packages/core/src/a.ts')
    expect(a?.lines.get(1)).toBe(3)
    expect(a?.lines.get(2)).toBe(0)
    expect(a?.branches.get(2)).toEqual({ covered: 1, total: 2 })
    expect(files.get('packages/core/src/b.ts')?.lines.get(7)).toBe(0)
  })

  it('counts only executable added lines: a comment or a type alias is not a coverage debt', () => {
    const results = diffCoverage(
      [{ file: 'packages/core/src/a.ts', added: new Set([1, 2, 3]), created: false }],
      parseLcov(text),
    )
    // Line 3 has no `DA` record, so it is not executable and does not count.
    expect(results[0]?.lines).toEqual({ total: 2, covered: 1 })
    expect(results[0]?.unmeasured).toEqual([])
    expect(results[0]?.branches).toEqual({ total: 2, covered: 1 })
  })

  it('counts every added line of a file the report does not contain at all', () => {
    const results = diffCoverage(
      [{ file: 'packages/core/src/never-measured.ts', added: new Set([10, 11]), created: true }],
      parseLcov(text),
    )
    expect(results[0]?.lines).toEqual({ total: 2, covered: 0 })
    expect(results[0]?.unmeasured).toEqual([10, 11])
  })
})

describe('the diff', () => {
  const diff = [
    'diff --git a/packages/core/src/a.ts b/packages/core/src/a.ts',
    '--- a/packages/core/src/a.ts',
    '+++ b/packages/core/src/a.ts',
    '@@ -10,0 +11,2 @@',
    '+one',
    '+two',
    'diff --git a/packages/core/src/new.ts b/packages/core/src/new.ts',
    '--- /dev/null',
    '+++ b/packages/core/src/new.ts',
    '@@ -0,0 +1,3 @@',
    '+a',
    '+b',
    '+c',
    '',
  ].join('\n')

  it('collects the new-side line numbers and marks a created file', () => {
    const files = parseDiff(diff)
    expect(files.map(file => file.file)).toEqual([
      'packages/core/src/a.ts',
      'packages/core/src/new.ts',
    ])
    expect([...files[0]!.added]).toEqual([11, 12])
    expect(files[1]?.created).toBe(true)
    expect([...files[1]!.added]).toEqual([1, 2, 3])
  })

  it('uses the created-file floor for a new file and the changed floor otherwise', () => {
    const report = diffCoverage(parseDiff(diff), new Map([
      ['packages/core/src/a.ts', { file: 'packages/core/src/a.ts', lines: new Map([[11, 1], [12, 0]]), branches: new Map() }],
      ['packages/core/src/new.ts', { file: 'packages/core/src/new.ts', lines: new Map([[1, 1], [2, 1], [3, 1]]), branches: new Map() }],
    ]))
    // a.ts is 50% against a 90% floor → fails; new.ts is 100% against 80% → passes.
    const checked = checkDiff(report, { changed: { lines: 90 }, added: { lines: 80 } })
    expect(checked.failures).toEqual([{ scope: 'packages/core/src/a.ts', metric: 'lines', floor: 90, measured: 50 }])
  })

  it('does not gate a file whose added lines are not executable', () => {
    const checked = checkDiff(
      [{ file: 'packages/core/src/types.ts', created: false, lines: { total: 0, covered: 0 }, branches: { total: 0, covered: 0 }, unmeasured: [] }],
      { changed: { lines: 90 }, added: { lines: 80 } },
    )
    expect(checked.failures).toEqual([])
  })
})

describe('the measured scope', () => {
  it('matches the vitest include: package sources, no barrels, no console, no declarations', () => {
    expect(isMeasured('packages/core/src/codec.ts')).toBe(true)
    expect(isMeasured('packages/core/src/index.ts')).toBe(false)
    expect(isMeasured('packages/core/src/types.d.ts')).toBe(false)
    expect(isMeasured('packages/console-app/src/app/appearance.ts')).toBe(false)
    expect(isMeasured('packages/http/src/server.mjs')).toBe(false)
    expect(isMeasured('vendor/cordis/src/index.ts')).toBe(false)
  })
})
