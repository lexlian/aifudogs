// SPDX-License-Identifier: Apache-2.0
/**
 * One identity per statement line.
 *
 * The same line was `budget-tag/interactive` in FOCUS and in the XLSX path
 * column, `Interactive` on the console, and the prefix-form again in the PDF —
 * three names for one row, in artefacts that claim to agree. The machine id and
 * the human label are two named facts now, and the statement carries the label
 * it decided at close.
 */

import { describe, expect, it } from 'vitest'
import {
  closePeriod,
  focusRow,
  lineDisplayName,
  lineResource,
  UNATTRIBUTED,
} from '../src/index.ts'
import type { LedgerRecord, StatementLine } from '../src/index.ts'

/** A line with the given identity fields. */
function line(identity: Partial<StatementLine>): StatementLine {
  return {
    costMicros: 1_000,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
    requests: 1,
    unpricedRequests: 0,
    ...identity,
  }
}

describe('the two named identities', () => {
  it('renders a direct charge as its own path', () => {
    const direct = line({ path: 'acme/emea' })
    expect(lineResource(direct)).toEqual({ id: 'acme/emea', name: 'acme/emea' })
    expect(lineDisplayName(direct)).toBe('acme/emea')
  })

  it('renders a tag charge with the prefix for the machine and the name for the human', () => {
    const tagged = line({ budgetTagId: 'interactive', budgetTagName: 'Interactive' })
    expect(lineResource(tagged)).toEqual({ id: 'budget-tag/interactive', name: 'Interactive' })
    expect(lineDisplayName(tagged)).toBe('Interactive')
  })

  it('falls back to the id when the tag had no name', () => {
    const unnamed = line({ budgetTagId: 'interactive' })
    expect(lineResource(unnamed)).toEqual({ id: 'budget-tag/interactive', name: 'interactive' })
    expect(lineDisplayName(unnamed)).toBe('interactive')
  })

  it('names the empty bucket once', () => {
    const none = line({})
    expect(UNATTRIBUTED).toBe('unattributed')
    expect(lineResource(none)).toEqual({ id: 'unattributed', name: 'unattributed' })
    expect(lineDisplayName(none)).toBe('unattributed')
  })
})

describe('the four artefacts read the one identity', () => {
  it('writes the same resource id into FOCUS and carries the display name', () => {
    const rows = [
      {
        requestId: 'r1',
        tenant: 'acme',
        model: 'mock-chat',
        usage: { inputTokens: 10, outputTokens: 5 },
        estimated: false,
        completedAt: '2026-10-10T00:00:00.000Z',
        costMicros: 1_000,
        attribution: { orgId: 'acme', budgetTagId: 'interactive', budgetTagName: 'Interactive' },
      },
    ] as unknown as LedgerRecord[]
    const closed = closePeriod(rows, { period: '2026-10', timezone: 'UTC', policy: 'budget-tag' })
    const only = closed.lines[0]!
    expect(only.displayName).toBe('Interactive')
    const focus = focusRow(closed, only)
    expect(focus.ResourceId).toBe('budget-tag/interactive')
    expect(focus.ResourceName).toBe('Interactive')
    expect(focus.AllocatedResourceName).toBe('Interactive')
  })

  it('keeps the display name on a direct charge', () => {
    const closed = closePeriod([
      {
        requestId: 'r1',
        tenant: 'acme',
        model: 'mock-chat',
        usage: { inputTokens: 10, outputTokens: 5 },
        estimated: false,
        completedAt: '2026-10-10T00:00:00.000Z',
        costMicros: 1_000,
        attribution: { orgId: 'acme', path: 'acme/emea' },
      },
    ] as unknown as LedgerRecord[], { period: '2026-10', timezone: 'UTC' })
    expect(closed.lines[0]?.displayName).toBe('acme/emea')
    expect(focusRow(closed, closed.lines[0]!).ResourceId).toBe('acme/emea')
  })
})
