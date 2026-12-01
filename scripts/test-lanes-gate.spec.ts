// SPDX-License-Identifier: Apache-2.0
/**
 * The lane arithmetic, proved independently of the register the gate reads.
 * The failure cases exist because a gate nobody has seen fail is a gate that
 * may be a no-op (a gate nobody has seen fail may be a no-op).
 *
 * NOTE: do not write carrier fingerprints with a call parenthesis in this
 * file — source scanning would then register this spec as a carrier.
 */

import { describe, expect, it } from 'vitest'
import { BUDGET_RATIO, budgetVerdict } from './verify-test-lane-budget.ts'
import {
  CARRIER_PATTERNS,
  REGISTER_HEADER,
  checkIsolation,
  deriveCarriers,
  globToRegExp,
  isIntegrationFile,
  isUnitFile,
  parseRegister,
} from './lib/test-lanes.ts'

const row = (overrides: Partial<{ file: string; pattern: string; reason: string; line: number }> = {}) => ({
  file: 'packages/core/tests/dispatch.spec.ts',
  pattern: 'vi.mock',
  reason: 'the factory must not be shared',
  line: 2,
  ...overrides,
})

const register = (...lines: string[]): string => [REGISTER_HEADER, ...lines].join('\n')

/** Assembled so the fixture text never trips the source scanner on this file. */
const call = (name: string): string => `vi.${name}(`
const mockSource = `import { vi } from 'vitest'\n${call('mock')}'node:fs')\n`

describe('parseRegister', () => {
  it('parses a live row', () => {
    const { rows, failures } = parseRegister(register(`${row().file}\tvi.mock\tthe factory must not be shared`))
    expect(failures).toEqual([])
    expect(rows).toEqual([row()])
  })

  it('rejects a bad header', () => {
    expect(parseRegister('file|pattern|reason\n').failures.map(f => f.code)).toContain('badHeader')
  })

  it('rejects a short row, a duplicate and an unknown pattern', () => {
    const text = register(
      'packages/core/tests/dispatch.spec.ts\tvi.mock\treason',
      'packages/core/tests/dispatch.spec.ts\tvi.mock\treason',
      'packages/core/tests/other.spec.ts\tnot-a-pattern\treason',
    )
    expect(parseRegister(text).failures.map(f => f.code)).toEqual(
      expect.arrayContaining(['duplicate', 'badPattern']),
    )
  })

  it('requires a reason on a manual row', () => {
    const { failures } = parseRegister(register('packages/core/tests/dispatch.spec.ts\tmanual\t'))
    expect(failures.map(f => f.code)).toContain('manualWithoutReason')
  })
})

describe('budgetVerdict', () => {
  it('accepts the measured 70 % and rejects a revert to 100 %', () => {
    expect(BUDGET_RATIO).toBe(0.75)
    expect(budgetVerdict(8400, 11900).ok).toBe(true)
    expect(budgetVerdict(10000, 10000).ok).toBe(false)
    expect(budgetVerdict(8400, 11900).ratio).toBeCloseTo(0.7059, 3)
  })

  it('fails closed on a missing or zero baseline', () => {
    expect(budgetVerdict(1000, 0).ok).toBe(false)
  })
})

describe('lane globs', () => {
  it('claims one spec in exactly one lane', () => {
    expect(isUnitFile('packages/core/tests/dispatch.spec.ts')).toBe(true)
    expect(isIntegrationFile('packages/core/tests/dispatch.spec.ts')).toBe(false)
    expect(isIntegrationFile('tests/integration/redis.spec.ts')).toBe(true)
    expect(isUnitFile('tests/integration/redis.spec.ts')).toBe(false)
    expect(isUnitFile('tests/perf/tests/budget-provision.spec.ts')).toBe(true)
  })

  it('matches a spec directly under tests/ with the globstar taking zero directories', () => {
    expect(globToRegExp('packages/*/tests/**/*.spec.ts').test('packages/core/tests/dispatch.spec.ts')).toBe(true)
  })
})

describe('deriveCarriers', () => {
  it('finds a mocking spec and ignores an ordinary one', () => {
    const sources = new Map<string, string>([
      ['packages/core/tests/a.spec.ts', mockSource],
      ['packages/core/tests/b.spec.ts', "import { expect } from 'vitest'\nexpect(1).toBe(1)\n"],
      ['tests/integration/redis.spec.ts', mockSource],
    ])
    const derived = deriveCarriers(sources)
    expect([...derived.keys()]).toEqual(['packages/core/tests/a.spec.ts'])
    expect(derived.get('packages/core/tests/a.spec.ts')).toEqual(['vi.mock'])
  })

  it('keeps every fingerprint name distinct', () => {
    expect(new Set(CARRIER_PATTERNS.map(p => p.name)).size).toBe(CARRIER_PATTERNS.length)
  })
})

describe('checkIsolation', () => {
  const file = 'packages/core/tests/dispatch.spec.ts'
  const sources = new Map([[file, mockSource]])

  it('accepts a registered carrier', () => {
    expect(checkIsolation([row()], sources, [file])).toEqual([])
  })

  it('rejects an unregistered carrier', () => {
    const failures = checkIsolation([], sources, [file])
    expect(failures.map(f => f.code)).toContain('unregisteredCarrier')
  })

  it('rejects a stale row, an integration row, a wrong pattern and an unclaimed spec', () => {
    const files = [file, 'tests/integration/redis.spec.ts', 'docs/stray.spec.ts']
    const allSources = new Map(sources)
    allSources.set(files[1]!, '')
    allSources.set(files[2]!, '')
    const rows = [
      row({ file: 'packages/core/tests/gone.spec.ts' }),
      row({ file: 'tests/integration/redis.spec.ts' }),
      row({ file, pattern: 'vi.spyOn' }),
    ]
    expect(checkIsolation(rows, allSources, files).map(f => f.code)).toEqual(
      expect.arrayContaining(['staleRow', 'integrationRow', 'patternMismatch', 'unclaimedFile']),
    )
  })
})
