// SPDX-License-Identifier: Apache-2.0
/** Proof tests for the exported-symbol reachability gate. */

import { describe, expect, it } from 'vitest'
import {
  checkReachability,
  parseAllowlist,
  parseExports,
  renderAllowlist,
  unreachableExports,
} from './lib/reachability.ts'

describe('the reachability gate', () => {
  it('parses named and type exports, including aliases', () => {
    const source = [
      'export { a, b as c }',
      'export type { D }',
      'export { internalThing } // @internal',
      'const local = 1',
    ].join('\n')
    expect(parseExports(source)).toEqual([
      { symbol: 'a', internal: false },
      { symbol: 'c', internal: false },
      { symbol: 'D', internal: false },
      { symbol: 'internalThing', internal: true },
    ])
  })

  it('flags an export with no shipped use but not one with a call site', () => {
    const byPackage = new Map([
      ['demo', [
        { symbol: 'used', internal: false },
        { symbol: 'dead', internal: false },
        { symbol: 'helper', internal: true },
      ]],
    ])
    // A declaration does not count as use; an import/call does.
    expect(unreachableExports(byPackage, [
      'export function dead() {}\nconst x = 1',
      'import { used } from "demo"\nused()',
    ])).toEqual([{ package: 'demo', symbol: 'dead' }])
  })

  it('fails a new dead export, a stale registration and a malformed row', () => {
    const current = [{ package: 'demo', symbol: 'dead' }]
    const rows = [
      { package: 'demo', symbol: 'dead', reason: 'legacy alias' },
      { package: 'demo', symbol: 'nowUsed', reason: 'was dead' },
    ]
    const { failures } = checkReachability(current, rows)
    expect(failures).toEqual(['demo:nowUsed: registered but now reachable — remove the allowlist row'])

    const fresh = checkReachability([{ package: 'demo', symbol: 'newDead' }], rows)
    expect(fresh.failures.some(line => line.includes('newDead: no shipped use'))).toBe(true)
  })

  it('round-trips the allowlist and rejects a bad header', () => {
    const rows = [{ package: 'demo', symbol: 'dead', reason: 'legacy alias' }]
    expect(parseAllowlist(renderAllowlist(rows))).toEqual({ rows, failures: [] })
    expect(parseAllowlist('nope\ndemo\tdead\treason').failures).toEqual(['allowlist header must be "package\\tsymbol\\treason"'])
  })
})
