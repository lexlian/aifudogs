// SPDX-License-Identifier: Apache-2.0
/**
 * 0-N budget tags on a statement (D88, §3.5; Q27 option A).
 *
 * The properties that matter: a line carries the whole flat list, its identity
 * stays the org path (the list never competes with it), FOCUS keeps the first
 * tag as the compatible key and carries the list beside it, a close copies the
 * snapshot instead of recomputing it, and the per-tag view is a non-additive
 * dimension that the artefacts say so themselves.
 */

import { describe, expect, it } from 'vitest'
import { attributionBudgetTags } from '@aifudogs/gateway-core'
import type { LedgerRecord } from '@aifudogs/gateway-accounting'
import {
  BUDGET_TAG_NOTE,
  closePeriod,
  focusRow,
  lineBudgetTags,
  lineDisplayName,
  lineResource,
  renderStatementXlsx,
  toFocusCsv,
  totalsByBudgetTag,
  validateFocusCsv,
} from '../src/index.ts'
import type {
  AllocationPolicy,
  ChargebackStatement,
  StatementLine,
  StatementTokens,
} from '../src/index.ts'

/** A ledger row with sensible defaults. */
function record(overrides: Partial<LedgerRecord> = {}): LedgerRecord {
  return {
    requestId: 'req-1',
    tenant: 'acme',
    model: 'mock-chat',
    usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    estimated: false,
    outcome: 'completed',
    aborted: false,
    terminatedByGuardrail: false,
    startedAt: '2026-11-10T23:00:00.000Z',
    completedAt: '2026-11-11T12:00:00.000Z',
    durationMs: 10,
    costMicros: 1_000,
    attribution: {
      orgId: 'acme',
      path: 'acme/eng',
      budgetTagIds: ['bt_prod', 'bt_team_mlops'],
      budgetTagNames: ['Prod', 'MLOps'],
      keyId: 'key-1',
    },
    ...overrides,
  }
}

const ZERO_TOKENS: StatementTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 }

/** One statement line, for a view built without a close. */
function line(overrides: Partial<StatementLine> = {}): StatementLine {
  return {
    costMicros: 1_000,
    tokens: ZERO_TOKENS,
    requests: 1,
    unpricedRequests: 0,
    ...overrides,
  }
}

/** A statement assembled by hand, so the total is known exactly. */
function statementOf(policy: AllocationPolicy, lines: readonly StatementLine[]): ChargebackStatement {
  return {
    period: '2026-11',
    timezone: 'UTC',
    policy,
    policyVersion: '1',
    closedAt: '2026-12-01T00:00:00.000Z',
    currency: 'USD',
    lines,
    totals: {
      costMicros: lines.reduce((total, entry) => total + entry.costMicros, 0),
      tokens: ZERO_TOKENS,
      requests: lines.reduce((total, entry) => total + entry.requests, 0),
      unpricedRequests: 0,
    },
  }
}

describe('the tag list a line carries', () => {
  it('reads a two-tag line as two and a legacy singular line as one', () => {
    expect(lineBudgetTags({ budgetTagIds: ['bt_prod', 'bt_team_mlops'], budgetTagNames: ['Prod', 'MLOps'] }))
      .toEqual({ ids: ['bt_prod', 'bt_team_mlops'], names: ['Prod', 'MLOps'] })
    expect(lineBudgetTags({ budgetTagId: 'bt_prod', budgetTagName: 'Prod' }))
      .toEqual({ ids: ['bt_prod'], names: ['Prod'] })
    expect(lineBudgetTags({})).toEqual({ ids: [], names: [] })
  })

  it('keeps the path as the identity when a line carries a path and two tags', () => {
    const direct = line({
      path: 'acme/eng',
      budgetTagIds: ['bt_prod', 'bt_team_mlops'],
      budgetTagNames: ['Prod', 'MLOps'],
    })
    expect(lineResource(direct)).toEqual({ id: 'acme/eng', name: 'acme/eng' })
    expect(lineDisplayName(direct)).toBe('acme/eng')
  })

  it('falls back to the first tag for the identity and shows every tag in the label', () => {
    const tagged = line({ budgetTagIds: ['bt_prod', 'bt_team_mlops'], budgetTagNames: ['Prod', 'MLOps'] })
    expect(lineResource(tagged)).toEqual({ id: 'budget-tag/bt_prod', name: 'Prod' })
    expect(lineDisplayName(tagged)).toBe('Prod, MLOps')
  })

  it('falls back to the ids in the label when no name was recorded', () => {
    const unnamed = line({ budgetTagIds: ['bt_prod', 'bt_team_mlops'] })
    expect(lineDisplayName(unnamed)).toBe('bt_prod, bt_team_mlops')
  })
})

describe('the FOCUS tag map carries the list, not a second identity', () => {
  it('writes the first tag as budget_tag and the list beside it', () => {
    const closed = closePeriod([record()], { period: '2026-11', policy: 'budget-tag' })
    const row = focusRow(closed, closed.lines[0]!)
    // A FOCUS row has exactly one allocated resource: the first tag stays the
    // compatible key an existing consumer joins on.
    expect(row.AllocatedResourceID).toBe('bt_prod')
    expect(row.AllocatedResourceName).toBe('Prod')
    expect(JSON.parse(row.AllocatedTags)).toEqual({
      budget_tag: 'bt_prod',
      budget_tags: 'bt_prod,bt_team_mlops',
      budget_tag_names: 'Prod,MLOps',
      budget_tags_note: BUDGET_TAG_NOTE,
    })
  })


  it('omits the names key and the caveat when the row knew only one tag', () => {
    const closed = closePeriod([record({
      attribution: { orgId: 'acme', budgetTagIds: ['bt_prod'] },
    })], { period: '2026-11', policy: 'budget-tag' })
    const row = focusRow(closed, closed.lines[0]!)
    expect(JSON.parse(row.AllocatedTags)).toEqual({ budget_tag: 'bt_prod', budget_tags: 'bt_prod' })
  })
})

describe('the per-tag view is a dimension, not a partition', () => {
  it('counts a two-tag line under both tags and says the totals are not additive', () => {
    const statement = statementOf('direct', [
      line({ path: 'acme/eng', budgetTagIds: ['a', 'b'], budgetTagNames: ['A', 'B'], costMicros: 1_000 }),
      line({ path: 'acme/sales', budgetTagIds: ['b'], budgetTagNames: ['B'], costMicros: 500 }),
      line({ path: 'acme/ops', costMicros: 200 }),
    ])
    const view = totalsByBudgetTag(statement.lines)
    expect(view.additive).toBe(false)
    expect(view.note).toBe(BUDGET_TAG_NOTE)
    expect(view.note).toMatch(/not a partition/)
    expect(view.tags).toEqual([
      { tagId: 'a', tagName: 'A', micros: 1_000, requests: 1 },
      { tagId: 'b', tagName: 'B', micros: 1_500, requests: 2 },
    ])
    // The property, asserted rather than tolerated: adding the tag totals up
    // double-counts the two-tag line and exceeds the statement total.
    const summed = view.tags.reduce((total, tag) => total + tag.micros, 0)
    expect(summed).toBe(2_500)
    expect(summed).toBeGreaterThan(statement.totals.costMicros)
    expect(statement.totals.costMicros).toBe(1_700)
  })

  it('counts a tag once per line even when the list repeats it', () => {
    const view = totalsByBudgetTag([line({ budgetTagIds: ['a', 'a', 'b'], requests: 2 })])
    expect(view.tags).toEqual([
      { tagId: 'a', micros: 1_000, requests: 2 },
      { tagId: 'b', micros: 1_000, requests: 2 },
    ])
  })

  it('keeps an untagged line out of the view but in the statement total', () => {
    const statement = statementOf('direct', [line({ path: 'acme/ops', costMicros: 200 })])
    expect(totalsByBudgetTag(statement.lines).tags).toEqual([])
    expect(statement.totals.costMicros).toBe(200)
  })
})

describe('the close copies the tag snapshot', () => {
  it('carries the arrays through and keeps the singular pair as element 0', () => {
    const closed = closePeriod([record()], { period: '2026-11' })
    const only = closed.lines[0]!
    expect(only.budgetTagIds).toEqual(['bt_prod', 'bt_team_mlops'])
    expect(only.budgetTagNames).toEqual(['Prod', 'MLOps'])
    expect(only.budgetTagId).toBe('bt_prod')
    expect(only.budgetTagName).toBe('Prod')
    // The round trip: the line reads back through the same rule the ledger row
    // used, so a statement and its attribution cannot disagree.
    expect(attributionBudgetTags(only)).toEqual({ ids: ['bt_prod', 'bt_team_mlops'], names: ['Prod', 'MLOps'] })
    expect(lineBudgetTags(only)).toEqual(attributionBudgetTags(only))
  })

  it('closes a legacy singular row to a one-element list', () => {
    const closed = closePeriod([record({
      attribution: { orgId: 'acme', budgetTagId: 'batch', budgetTagName: 'Batch jobs' },
    })], { period: '2026-11' })
    const only = closed.lines[0]!
    expect(only.budgetTagIds).toEqual(['batch'])
    expect(only.budgetTagNames).toEqual(['Batch jobs'])
    expect(only.budgetTagId).toBe('batch')
    expect(only.budgetTagName).toBe('Batch jobs')
  })
})

describe('the rendered statement shows every tag', () => {
  it('prints both names in the tag cell and states the caveat', async () => {
    const statement = closePeriod([record()], { period: '2026-11', policy: 'budget-tag' })
    const ExcelJS = (await import('exceljs')).default
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load((await renderStatementXlsx(statement)) as never)
    const sheet = workbook.worksheets[0]!
    // Row 1 title, 2 policy, 3 totals, 4 caveat, 5 blank, 6 header, 7 first line.
    expect(sheet.getCell('A4').value).toBe(BUDGET_TAG_NOTE)
    expect(sheet.getCell('B7').value).toBe('Prod, MLOps')
  })

  it('leaves a single-tag statement without the caveat', async () => {
    const statement = closePeriod([record({
      attribution: { orgId: 'acme', budgetTagId: 'batch', budgetTagName: 'Batch jobs' },
    })], { period: '2026-11', policy: 'budget-tag' })
    const ExcelJS = (await import('exceljs')).default
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.load((await renderStatementXlsx(statement)) as never)
    const sheet = workbook.worksheets[0]!
    expect(sheet.getCell('A4').value).toBeNull()
    expect(sheet.getCell('B6').value).toBe('Batch jobs')
  })
})
