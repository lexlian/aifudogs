// SPDX-License-Identifier: Apache-2.0
/**
 * source-scan + parity gate for the **key-entitlement kind** closed set.
 *
 * `KEY_ENTITLEMENT_KINDS` in `store.ts` is the one typed owner of this set; the
 * `KeyEntitlementKind` union is derived from it, and the SQL `CHECK` authored in
 * `src/sql/identity.sql` (embedded in `src/sql/generated.ts`) is checked against
 * it. A new entitlement kind that misses the SQL literal — or an extra literal
 * in the SQL — fails here.
 *
 * This is deliberately a *different* set from `BUDGET_TARGET_KINDS`: they share
 * only `budget_tag`. The SQL generator copies `.sql` files verbatim and forbids
 * JS interpolation, so it cannot consume a TS tuple; this parity spec is the
 * gate that keeps the generated literal in step with the typed owner.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BUDGET_TARGET_KINDS } from '@aifudogs/gateway-budget'
import { KEY_ENTITLEMENT_KINDS } from '../src/store.ts'
import type { KeyEntitlementKind } from '../src/store.ts'
import { SQL_STATEMENTS } from '../src/sql/generated.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

/** The shipped values, pinned from earlier behaviour. */
const EXPECTED = ['model', 'virtual_model', 'operation', 'budget_tag'] as const

/** Extract the quoted literals inside `CHECK (kind IN (...))`. */
function kindCheckLiterals(source: string): string[] {
  const match = /CHECK \(kind IN \(([^)]*)\)\)/.exec(source)
  expect(match, 'the key_entitlement CREATE must carry a kind CHECK').not.toBeNull()
  return [...match![1]!.matchAll(/'([a-z_]+)'/g)].map(entry => entry[1]!)
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

describe('one typed owner for the key-entitlement kind set', () => {
  it('keeps the exact shipped union and tuple', () => {
    expect([...KEY_ENTITLEMENT_KINDS]).toEqual([...EXPECTED])
    // Compile-time: the public union is exactly the tuple's member type.
    const unionIsTupleMembers: Equal<KeyEntitlementKind, (typeof KEY_ENTITLEMENT_KINDS)[number]> = true
    expect(unionIsTupleMembers).toBe(true)
    const accepts: readonly KeyEntitlementKind[] = KEY_ENTITLEMENT_KINDS
    expect(accepts).toEqual(EXPECTED)
  })

  it('has no second union declaration in store.ts', () => {
    const store = read('../src/store.ts')
    expect(store).toContain('export const KEY_ENTITLEMENT_KINDS =')
    expect(store).not.toMatch(/export type KeyEntitlementKind = '/)
  })

  it('keeps the authored SQL and the generated CHECK in step with the tuple, no extras', () => {
    const authored = kindCheckLiterals(read('../src/sql/identity.sql'))
    const generated = kindCheckLiterals(SQL_STATEMENTS['identity.rebuildKeyEntitlements.create'])

    expect([...authored].sort()).toEqual([...EXPECTED].sort())
    expect([...generated].sort()).toEqual([...EXPECTED].sort())
    expect(authored.length).toBe(EXPECTED.length)
    expect(generated.length).toBe(EXPECTED.length)
  })

  it('does not confuse the two closed sets — only budget_tag is shared', () => {
    const shared = KEY_ENTITLEMENT_KINDS.filter(kind =>
      (BUDGET_TARGET_KINDS as readonly string[]).includes(kind))
    expect(shared).toEqual(['budget_tag'])

    // A budget-only kind must never be accepted by the key_entitlement CHECK.
    const generated = kindCheckLiterals(SQL_STATEMENTS['identity.rebuildKeyEntitlements.create'])
    for (const kind of BUDGET_TARGET_KINDS) {
      if (kind !== 'budget_tag') expect(generated).not.toContain(kind)
    }
  })
})
