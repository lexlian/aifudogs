// SPDX-License-Identifier: Apache-2.0
/**
 * source-scan + parity gate for the **budget target-kind** closed set.
 *
 * `BUDGET_TARGET_KINDS_TABLE` in `snapshot.ts` is the one keyed owner: the
 * exported type, `BUDGET_TARGET_KINDS`, the label prefix and the reservation-key
 * segment all derive from it. A sixth kind added to the set without a label or
 * a prefix — or a second literal list creeping back into a consumer — fails
 * here. The shipped label/segment pairs are pinned so the refactor cannot
 * change what a refusal or a counter key looks like.
 *
 * Note: the SQL `CHECK` in `control` is a *different* closed set
 * (`KeyEntitlementKind`); its gate lives in `control/tests/entitlement-kind-
 * taxonomy.spec.ts`. Only `budget_tag` is shared, so requiring every budget
 * kind to appear in that SQL literal would be wrong.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BUDGET_TARGET_KINDS, BUDGET_TARGET_KINDS_TABLE } from '../src/snapshot.ts'
import { rateLabel, spendLabel, targetLabel } from '../src/labels.ts'
import { budgetKey, rateLimitKey, targetSegment } from '../src/window.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

/** The shipped label/segment pairs, pinned from earlier behaviour. */
const EXPECTED = {
  unit:       { label: 'unit',       segment: 'u'  },
  budget_tag: { label: 'budget-tag', segment: 'bt' },
  key:        { label: 'key',        segment: 'k'  },
  principal:  { label: 'principal',  segment: 'p'  },
} as const

/** Read the keyed table's keys out of the source, so a source edit is caught. */
function tableKeysFromSource(): string[] {
  const source = read('../src/snapshot.ts')
  const match = /export const BUDGET_TARGET_KINDS_TABLE = \{([\s\S]*?)\n\} as const/.exec(source)
  expect(match, 'the one keyed table must be declared in snapshot.ts').not.toBeNull()
  return [...match![1]!.matchAll(/^  ([a-z_]+):/gm)].map(entry => entry[1]!)
}

describe('one keyed table owns the budget target-kind set', () => {
  it('has no extras in either direction: table, source and exported set agree', () => {
    const sourceKeys = tableKeysFromSource().sort()
    const runtimeKeys = Object.keys(BUDGET_TARGET_KINDS_TABLE).sort()
    const exported = [...BUDGET_TARGET_KINDS].sort()

    expect(sourceKeys).toEqual(exported)
    expect(runtimeKeys).toEqual(exported)
    expect(exported).toEqual(Object.keys(EXPECTED).sort())
  })

  it('keeps every shipped label and prefix value (no behaviour change)', () => {
    expect({ ...BUDGET_TARGET_KINDS_TABLE }).toEqual(EXPECTED)
  })

  it('renders labels from the table, exactly as before', () => {
    for (const kind of BUDGET_TARGET_KINDS) {
      expect(targetLabel(kind, 'x'), `label for ${kind}`).toBe(`${EXPECTED[kind].label}/x`)
    }
    expect(BUDGET_TARGET_KINDS.map(kind => targetLabel(kind, 'x'))).toEqual([
      'unit/x', 'budget-tag/x', 'key/x', 'principal/x',
    ])
    // The two label helpers still agree with targetLabel for every kind.
    for (const kind of BUDGET_TARGET_KINDS) {
      expect(rateLabel({ targetKind: kind, targetId: 'x', rpm: 1 })).toBe(`RPM ${targetLabel(kind, 'x')}`)
      expect(spendLabel({ targetKind: kind, targetId: 'x' })).toBe(targetLabel(kind, 'x'))
    }
  })

  it('builds reservation keys from the same prefixes', () => {
    const at = new Date('2026-11-19T10:31:00.000Z')
    for (const kind of BUDGET_TARGET_KINDS) {
      const segment = EXPECTED[kind].segment
      expect(targetSegment(kind), `segment for ${kind}`).toBe(segment)
      expect(rateLimitKey('acme', 'rpm', kind, 'id', at))
        .toBe(`aifudogs:rate:acme:rpm:${segment}:id:2026-11-19T10:31`)
      expect(budgetKey('acme', 'daily', kind, 'id', '2026-11-19'))
        .toBe(`aifudogs:budget:acme:d:${segment}:id:2026-11-19`)
    }
  })

  it('leaves no second label or prefix list in the consumers', () => {
    const labels = read('../src/labels.ts')
    const window = read('../src/window.ts')

    expect(labels).not.toMatch(/case\s+'(unit|budget_tag|key|principal)'/)
    expect(labels).not.toContain("'budget-tag/")
    expect(window).not.toMatch(/return kind === '/)
    expect(window).not.toContain("'u' | 'bt' | 'k' | 'p'")
  })
})
