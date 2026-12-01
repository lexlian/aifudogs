// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { attributionBudgetTags } from '@aifudogs/gateway-core'
import type { Principal } from '@aifudogs/gateway-core'
import { attributionOf } from '../src/usage-record.ts'

/**
 * The budget tag list on a usage row (D88).
 *
 * The row carries `budgetTagIds[]` and, when every name was known at request
 * time, the index-aligned `budgetTagNames[]`. The singular fields stay as
 * first-tag aliases for one format generation, and a row that carries only them
 * reads as a one-element list.
 */

const principal: Principal = {
  tenant: 'acme',
  orgUnitId: 'platform',
  path: 'acme/eng/platform',
  budgetTagId: 'bt-b',
  budgetTags: ['bt-b', 'bt-a'],
  keyId: 'key-1',
  principalId: 'service-1',
  roles: [],
}

describe('budget tag attribution (D88)', () => {
  it('writes every tag in principal order with index-aligned names', () => {
    const attribution = attributionOf(principal, {
      budgetTags: [
        { id: 'bt-a', name: 'Team A' },
        { id: 'bt-b', name: 'Team B' },
      ],
    })
    expect(attribution?.budgetTagIds).toEqual(['bt-b', 'bt-a'])
    expect(attribution?.budgetTagNames).toEqual(['Team B', 'Team A'])
    // The singular aliases are the first tag and its name.
    expect(attribution?.budgetTagId).toBe('bt-b')
    expect(attribution?.budgetTagName).toBe('Team B')
    expect(attributionBudgetTags(attribution)).toEqual({
      ids: ['bt-b', 'bt-a'],
      names: ['Team B', 'Team A'],
    })
  })

  it('omits the name list when any name was unknown, keeping the ids authoritative', () => {
    const attribution = attributionOf(principal, { budgetTags: [{ id: 'bt-a', name: 'Team A' }] })
    expect(attribution?.budgetTagIds).toEqual(['bt-b', 'bt-a'])
    // A partial list would pair a name with the wrong id, so it is omitted; the
    // alias still names the first tag that had a known name.
    expect(attribution).not.toHaveProperty('budgetTagNames')
    expect(attribution?.budgetTagName).toBe('Team A')
    expect(attributionBudgetTags(attribution)).toEqual({ ids: ['bt-b', 'bt-a'], names: [] })
  })

  it('writes a legacy singular tag as a one-element list', () => {
    const legacy: Principal = { ...principal, budgetTags: undefined, budgetTagId: 'bt-a' }
    const attribution = attributionOf(legacy, { budgetTagName: 'Team A' })
    expect(attribution?.budgetTagIds).toEqual(['bt-a'])
    expect(attribution).not.toHaveProperty('budgetTagNames')
    expect(attribution?.budgetTagId).toBe('bt-a')
    expect(attribution?.budgetTagName).toBe('Team A')
    // A legacy row reads as the one-element list its singular alias names.
    expect(attributionBudgetTags({ budgetTagId: 'bt-a', budgetTagName: 'Team A' })).toEqual({
      ids: ['bt-a'],
      names: ['Team A'],
    })
  })

  it('records no tag fields for a key with no tag, which is valid', () => {
    const untagged: Principal = { ...principal, budgetTags: undefined, budgetTagId: undefined }
    const attribution = attributionOf(untagged, { budgetTags: [] })
    expect(attribution?.orgId).toBe('acme')
    expect(attribution).not.toHaveProperty('budgetTagIds')
    expect(attribution).not.toHaveProperty('budgetTagNames')
    expect(attribution).not.toHaveProperty('budgetTagId')
    expect(attributionBudgetTags(attribution)).toEqual({ ids: [], names: [] })
  })
})
