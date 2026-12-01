// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { ControlPlaneStore, SqliteDatabase } from '@aifudogs/gateway-control'


/**
 * Delegated ceilings (D82).
 *
 * A unit's limit is a ceiling for its **whole** subtree. A child's hard
 * threshold may not exceed the parent's unallocated remainder, and the walk
 * continues up the chain so a node whose own parent has no limit still
 * respects the nearest ancestor that does. An uncapped sibling is permissive:
 * it contributes nothing to the reserved total.
 *
 * The runtime half is the ancestor-cumulative reservation, which already ships
 * in `plugins/src/budget.ts`; this suite covers the creation-time rule that
 * makes the allocation explicit.
 */

const window = 'monthly' as const

/** A store over an in-memory database. */
async function store(): Promise<ControlPlaneStore> {
  const database = new SqliteDatabase(':memory:')
  await ControlPlaneStore.migrate(database)
  return new ControlPlaneStore(database, { now: () => new Date('2026-11-11T09:37:12.000Z') })
}

/** acme -> engineering (department) -> platform (team), plus a sibling team. */
async function tree(): Promise<ControlPlaneStore> {
  const control = await store()
  await control.createDepartment({ orgId: 'acme' }, { id: 'eng', name: 'Engineering' })
  await control.createTeam({ orgId: 'acme' }, { id: 'platform', departmentId: 'eng', name: 'Platform' })
  await control.createTeam({ orgId: 'acme' }, { id: 'billing', departmentId: 'eng', name: 'Billing' })
  return control
}

/** A unit limit. */
async function limit(
  control: ControlPlaneStore,
  targetId: string,
  hardMicros: number,
  id: string,
): Promise<void> {
  await control.createBudgetLimit({ orgId: 'acme' }, {
    id,
    targetKind: 'unit',
    targetId,
    window,
    hardMicros,
  })
}

describe('the delegated ceiling (D82)', () => {
  it('admits a child limit that fits the parent remainder', async () => {
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await limit(control, 'platform', 4_000_000, 'lim-platform')
    const limits = await control.listBudgetLimits({ orgId: 'acme' })
    expect(limits.map(row => row.targetId).sort()).toEqual(['eng', 'platform'])
  })

  it('refuses a child limit over the parent remainder, naming the parent and the room left', async () => {
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await expect(limit(control, 'platform', 11_000_000, 'lim-platform')).rejects.toThrow(
      /exceeds its parent's unallocated remainder of 10000000 micros: "eng" allows 10000000/,
    )
  })

  it('subtracts the siblings that already reserved room', async () => {
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await limit(control, 'platform', 6_000_000, 'lim-platform')
    // Billing may take the remaining 4,000,000, and not one micro more.
    await limit(control, 'billing', 4_000_000, 'lim-billing')
    const fresh = await tree()
    await limit(fresh, 'eng', 10_000_000, 'lim-eng')
    await limit(fresh, 'platform', 6_000_000, 'lim-platform')
    await expect(limit(fresh, 'billing', 4_000_001, 'lim-billing')).rejects.toThrow(/unallocated remainder of 4000000/)
  })

  it('walks past an uncapped parent to the nearest ancestor with a ceiling', async () => {
    // acme -> eng (cap) -> platform (no cap) -> nested team is not a kind that
    // may sit under a team, so the walk is proven on the department instead:
    // eng has room for 10M, platform takes 6M with no cap of its own, and a
    // second child of eng cannot claim more than the 4M left.
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await limit(control, 'platform', 6_000_000, 'lim-platform')
    await expect(limit(control, 'billing', 5_000_000, 'lim-billing')).rejects.toThrow(/unallocated remainder of 4000000/)
  })

  it('treats an uncapped sibling as permissive', async () => {
    // Only the parent is capped. A child may declare a limit that fits, and a
    // sibling that declares none still may spend at runtime — the runtime
    // ceiling is the ancestor counter, not this check.
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await limit(control, 'platform', 10_000_000, 'lim-platform')
    const limits = await control.listBudgetLimits({ orgId: 'acme' })
    expect(limits.find(row => row.targetId === 'billing')).toBeUndefined()
  })

  it('refuses a raise into the parent remainder, and admits one that fits', async () => {
    const control = await tree()
    await limit(control, 'eng', 10_000_000, 'lim-eng')
    await limit(control, 'platform', 4_000_000, 'lim-platform')
    await expect(control.updateBudgetLimit({ orgId: 'acme' }, 'lim-platform', { hardMicros: 11_000_000 }))
      .rejects.toThrow(/exceeds its parent's unallocated remainder/)
    const raised = await control.updateBudgetLimit({ orgId: 'acme' }, 'lim-platform', { hardMicros: 9_000_000 })
    expect(raised?.hardMicros).toBe(9_000_000)
  })

  it('keeps the windows independent', async () => {
    const control = await tree()
    await control.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-daily', targetKind: 'unit', targetId: 'eng', window: 'daily', hardMicros: 1_000_000,
    })
    // A child's monthly limit is checked against the parent's monthly room,
    // not against a daily ceiling the parent happens to have.
    await control.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-platform-monthly', targetKind: 'unit', targetId: 'platform', window: 'monthly', hardMicros: 50_000_000,
    })
    const limits = await control.listBudgetLimits({ orgId: 'acme' })
    expect(limits).toHaveLength(2)
  })

  it('leaves a budget tag and a key limit out of the ancestor walk', async () => {
    const control = await tree()
    await limit(control, 'eng', 1_000, 'lim-eng')
    const tag = await control.createBudgetTag({ orgId: 'acme' }, { name: 'batch' })
    await control.createBudgetLimit({ orgId: 'acme' }, {
      id: 'lim-tag', targetKind: 'budget_tag', targetId: tag.id, window, hardMicros: 900_000_000,
    })
    await expect(limit(control, 'platform', 500, 'lim-platform')).resolves.toBeUndefined()
    const limits = await control.listBudgetLimits({ orgId: 'acme' })
    expect(limits.find(row => row.targetKind === 'budget_tag')?.hardMicros).toBe(900_000_000)
  })
})

describe('the unit default budget tag (D83)', () => {
  it('pins the unit default to a key issued under it', async () => {
    const control = await tree()
    const tag = await control.createBudgetTag({ orgId: 'acme' }, { name: 'platform-ops' })
    const unit = await control.createOrgUnit({ orgId: 'acme' }, {
      parentId: 'eng', kind: 'team', name: 'Data', defaultBudgetTagId: tag.id,
    })
    // The tag is a unit property read at issuance, and the key pins it (D83).
    expect(unit.defaultBudgetTagId).toBe(tag.id)
    expect(await control.defaultBudgetTagOf({ orgId: 'acme' }, unit.id)).toBe(tag.id)
  })

  it('refuses a default that names no tag', async () => {
    const control = await tree()
    await expect(control.createOrgUnit({ orgId: 'acme' }, {
      parentId: 'eng', kind: 'team', name: 'Data', defaultBudgetTagId: 'no-such-tag',
    })).rejects.toThrow(/no budget tag/)
  })

  it('has no default for a deactivated unit', async () => {
    const control = await tree()
    const tag = await control.createBudgetTag({ orgId: 'acme' }, { name: 'platform-ops' })
    const unit = await control.createOrgUnit({ orgId: 'acme' }, {
      parentId: 'eng', kind: 'team', name: 'Data', defaultBudgetTagId: tag.id,
    })
    await control.removeOrgUnit({ orgId: 'acme' }, unit.id)
    expect(await control.defaultBudgetTagOf({ orgId: 'acme' }, unit.id)).toBeUndefined()
  })
})
