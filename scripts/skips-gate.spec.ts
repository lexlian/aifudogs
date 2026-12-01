// SPDX-License-Identifier: Apache-2.0
/**
 * The skip-accounting arithmetic, proved independently of the tree the gate
 * scans. Each case states a property `verify:skips` depends on; the failure
 * cases exist because a gate nobody has seen fail is a gate that may be a
 * no-op (a gate nobody has seen fail may be a no-op).
 */

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  checkSkips,
  findSkips,
  kindOfCondition,
  parseQuarantine,
  type SkipSite,
} from './lib/skipscan.ts'

describe('the scanner', () => {
  /** Write a fixture file and return its content — the scanner runs on file text. */
  function fixture(text: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'skipscan-'))
    const file = join(dir, 'fixture.spec.ts')
    writeFileSync(file, text, 'utf8')
    return readFileSync(file, 'utf8')
  }

  it('finds plain it.skip and describe.skip calls with their titles', () => {
    const source = fixture(`it('runs', () => {})
describe.skip('a whole suite', () => {})
it.skip('a parked case', () => {})`)
    const sites = findSkips(source)
    expect(sites.map(site => site.title)).toEqual(['a whole suite', 'a parked case'])
    expect(sites[0]?.condition).toBe('')
  })

  it('reads a skipIf condition whole, including nested parens', () => {
    const source = fixture('it.skipIf(!nativeAvailable())(\'the native path\', () => {})')
    const sites = findSkips(source)
    expect(sites[0]?.title).toBe('the native path')
    expect(sites[0]?.condition).toBe('!nativeAvailable()')
  })

  it('reads an env condition and reports the line', () => {
    const source = fixture(`const enabled = process.env.AIFUDOGS_L7_E2E === '1'
describe.skipIf(!enabled)('behind nginx', () => {})`)
    const sites = findSkips(source)
    expect(sites[0]?.condition).toBe('!enabled')
    expect(sites[0]?.line).toBe(2)
  })

  it('reads a title that starts on the line after a skipIf call', () => {
    const source = fixture(`it.skipIf(CHROME === undefined || !CONSOLE_BUILT)(
  'signs in through the console in a headless browser',
  async () => {})`)
    const sites = findSkips(source)
    expect(sites[0]?.title).toBe('signs in through the console in a headless browser')
    expect(sites[0]?.condition).toBe('CHROME === undefined || !CONSOLE_BUILT')
  })

  it('does not count a skip call that is quoted in a string or comment', () => {
    const source = fixture(`const example = "it.skip('quoted', () => {})"
// describe.skip('commented out', () => {})
it('runs', () => {})`)
    expect(findSkips(source)).toEqual([])
  })

  it('does not mistake a regex literal containing a quote for a string', () => {
    const source = fixture(`const action = /action="([^"]*)"/.exec(form[0])
describe.skipIf(!enabled)('behind nginx', () => {})`)
    const sites = findSkips(source)
    expect(sites.map(site => site.title)).toEqual(['behind nginx'])
  })

  it('ignores calls that are not skips', () => {
    expect(findSkips(fixture('it(\'skip\', () => {})'))).toEqual([])
  })
})

describe('the classification', () => {
  it('calls an env-driven condition environment', () => {
    expect(kindOfCondition('!process.env.REDIS_URL')).toBe('environment')
    expect(kindOfCondition('redisUrl === undefined')).toBe('environment')
    expect(kindOfCondition('!enabled')).toBe('environment')
    expect(kindOfCondition('!available')).toBe('environment')
    expect(kindOfCondition('local === null')).toBe('environment')
    expect(kindOfCondition('!nativeAvailable()')).toBe('environment')
    expect(kindOfCondition('CHROME === undefined || !CONSOLE_BUILT')).toBe('environment')
  })

  it('calls a capability condition capability', () => {
    expect(kindOfCondition('!implementation.supportsLimits')).toBe('capability')
  })

  it('calls anything else a time-boxed quarantine', () => {
    expect(kindOfCondition('!isFixedYet()')).toBe('quarantine')
    expect(kindOfCondition('')).toBe('quarantine')
  })
})

describe('the register', () => {
  const site = (overrides: Partial<SkipSite>): SkipSite => ({
    file: 'tests/integration/example.spec.ts',
    title: 'needs a live model',
    line: 12,
    condition: '!enabled',
    kind: 'environment',
    ...overrides,
  })

  const row = (overrides: Partial<import('./lib/skipscan.ts').QuarantineRow>): import('./lib/skipscan.ts').QuarantineRow => ({
    file: 'tests/integration/example.spec.ts',
    title: 'needs a live model',
    kind: 'environment',
    owner: 'someone@example.com',
    reason: 'gated by AIFUDOGS_LOCAL_LLM_URL',
    expiry: 'never',
    line: 2,
    ...overrides,
  })

  it('passes a site that is registered with matching kind and never expiry', () => {
    const { failures } = checkSkips([site({})], [row({})], '2026-11-14')
    expect(failures).toEqual([])
  })

  it('fails a site nobody registered', () => {
    const { failures } = checkSkips([site({})], [], '2026-11-14')
    expect(failures[0]?.code).toBe('unregistered')
    expect(failures[0]?.scope).toContain('needs a live model')
  })

  it('fails a stale row that names a skip which no longer exists', () => {
    const { failures } = checkSkips([], [row({})], '2026-11-14')
    expect(failures[0]?.code).toBe('stale')
  })

  it('fails a row whose kind contradicts the condition', () => {
    const { failures } = checkSkips([site({})], [row({ kind: 'quarantine', expiry: '2026-11-20' })], '2026-11-14')
    expect(failures.some(failure => failure.code === 'kindMismatch')).toBe(true)
  })

  it('fails an expired quarantine', () => {
    const { failures } = checkSkips(
      [site({ condition: '!isFixedYet()', kind: 'quarantine' })],
      [row({ kind: 'quarantine', condition: '!isFixedYet()', expiry: '2026-11-01' })],
      '2026-11-14',
    )
    expect(failures.some(failure => failure.code === 'badExpiry' && /expired/.test(failure.message))).toBe(true)
  })

  it('fails a quarantine parked beyond the 14-day window', () => {
    const { failures } = checkSkips(
      [site({ condition: '!isFixedYet()', kind: 'quarantine' })],
      [row({ kind: 'quarantine', expiry: '2026-12-15' })],
      '2026-11-14',
    )
    expect(failures.some(failure => failure.code === 'badExpiry' && /at most 14/.test(failure.message))).toBe(true)
  })

  it('fails a permanent skip that is not permanent', () => {
    const { failures } = checkSkips([site({})], [row({ expiry: '2026-12-01' })], '2026-11-14')
    expect(failures.some(failure => failure.code === 'badExpiry')).toBe(true)
  })

  it('parses a bad header as a structural failure', () => {
    const { failures } = parseQuarantine('nope\tnot\tthe\tregister\n')
    expect(failures.some(failure => failure.code === 'badHeader')).toBe(true)
  })
})
