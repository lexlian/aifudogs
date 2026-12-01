// SPDX-License-Identifier: Apache-2.0
/**
 * One rendering of a budget target.
 *
 * The label is what a `402`/`429` names and what `X-Gateway-Budget-Warning`
 * carries. It was rendered three times inside the budget plugin — for the
 * identity set, for the spend limits and for the rate limits — so a warning and
 * its refusal could name one scope differently, and a fourth target kind would
 * have fallen through a `default` branch. This spec drives every rendering from
 * `BUDGET_TARGET_KINDS`, so a kind added to the snapshot fails until it is
 * labelled.
 */

import { describe, expect, it } from 'vitest'
import { BUDGET_TARGET_KINDS } from '../src/snapshot.ts'
import { rateLabel, spendLabel, targetLabel, unitPathLabel } from '../src/labels.ts'

describe('the target label', () => {
  it('renders every kind with its one prefix', () => {
    expect(BUDGET_TARGET_KINDS.map(kind => targetLabel(kind, 'x'))).toEqual([
      'unit/x',
      'budget-tag/x',
      'key/x',
      'principal/x',
    ])
  })

  it('is what a rate-limit refusal appends to its dimension, for every kind', () => {
    for (const kind of BUDGET_TARGET_KINDS) {
      expect(rateLabel({ targetKind: kind, targetId: 'x', rpm: 1 })).toBe(`RPM ${targetLabel(kind, 'x')}`)
    }
  })

  it('derives the dimension from the thresholds the limit carries', () => {
    expect(rateLabel({ targetKind: 'key', targetId: 'k', rpm: 1 })).toBe('RPM key/k')
    expect(rateLabel({ targetKind: 'key', targetId: 'k', tpm: 1 })).toBe('TPM key/k')
    expect(rateLabel({ targetKind: 'key', targetId: 'k', rpm: 1, tpm: 1 })).toBe('RPM/TPM key/k')
  })
})

describe('a unit label is the real path, cut at the target', () => {
  it('stops at the node the limit binds', () => {
    expect(unitPathLabel('acme/emea/platform', 'emea')).toBe('acme/emea')
  })

  it('names a tenant-defined kind the way it exists', () => {
    // D85: a level the gateway has never heard of is still a level.
    expect(unitPathLabel('acme/guild/ops', 'ops')).toBe('acme/guild/ops')
  })

  it('renders the whole path when the target is not on it', () => {
    // A refusal still names a real scope rather than an empty string; this is
    // the behaviour the deleted in-plugin copy had.
    expect(unitPathLabel('acme/emea', 'north')).toBe('acme/emea')
  })

  it('falls back to the prefix-and-id form for an empty path', () => {
    expect(unitPathLabel('', 'eng')).toBe('unit/eng')
  })

  it('finds a UUID node id in a paired path, never its display segment', () => {
    const eng = '11111111-1111-4111-8111-111111111111'
    const platform = '22222222-2222-4222-8222-222222222222'
    const path = `acme/engineering/${eng}/platform/${platform}`
    expect(unitPathLabel(path, platform)).toBe(`acme/${eng}/${platform}`)
    // A display segment is not a unit: naming one renders the whole path
    // rather than cutting at it.
    expect(unitPathLabel(path, 'engineering')).toBe(`acme/${eng}/${platform}`)
  })
})

describe('a spend label', () => {
  it('uses the path for a unit and the prefix for every other kind', () => {
    expect(spendLabel({ targetKind: 'unit', targetId: 'emea' }, 'acme/emea'))
      .toBe('acme/emea')
    expect(spendLabel({ targetKind: 'budget_tag', targetId: 'batch' }))
      .toBe('budget-tag/batch')
    expect(spendLabel({ targetKind: 'key', targetId: 'k1' })).toBe('key/k1')
    expect(spendLabel({ targetKind: 'principal', targetId: 'p1' })).toBe('principal/p1')
  })

  it('falls back to unit/<id> when the credential carries no path', () => {
    expect(spendLabel({ targetKind: 'unit', targetId: 'eng' })).toBe('unit/eng')
    expect(spendLabel({ targetKind: 'unit', targetId: 'eng' }, '')).toBe('unit/eng')
  })

  it('names the same target a rate limit names, for every non-unit kind', () => {
    for (const kind of BUDGET_TARGET_KINDS.filter(entry => entry !== 'unit')) {
      expect(spendLabel({ targetKind: kind, targetId: 'x' }))
        .toBe(rateLabel({ targetKind: kind, targetId: 'x', rpm: 1 }).split(' ')[1])
    }
  })
})
