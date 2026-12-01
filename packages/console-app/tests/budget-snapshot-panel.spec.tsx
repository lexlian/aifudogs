// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Budgets } from '../src/screens/Budgets.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { BudgetSnapshotDocument, BudgetSnapshotVerification, Session } from '../src/lib/api.ts'

/**
 * The Budgets screen's signed-snapshot panel.
 *
 * The panel is read-only: it renders the signed fact (generation, compile time,
 * age, counts, signature prefix) and asks the control plane to re-sign and
 * verify. A refused verification is a named state, never a fake "Verified".
 */

// One generation: the stable content digest is identical in the GET document
// and the Verify result. The bundle is the signature; the panel has no HMAC.
const DIGEST = '9f8e7d6c5b4a3210fedcba9876543210'

const verified: BudgetSnapshotVerification = {
  ok: true,
  generation: 7,
  counts: { tags: 1, limits: 2, rateLimits: 1, exceptions: 0 },
  contentDigest: DIGEST,
}

const signed: BudgetSnapshotDocument = {
  snapshot: {
    generation: 7,
    // Two days old: every test sees a stale snapshot and a stable age readout.
    compiledAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    timezones: { acme: 'UTC' },
    tags: [{ orgId: 'acme', id: 'batch', name: 'batch' }],
    limits: [
      { id: 'lim_1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'batch', window: 'daily', hardMicros: 5_000_000, warnMicros: 4_000_000, anchorAt: '2026-11-18T00:00:00.000Z', createdAt: '2026-11-18T00:00:00.000Z' },
      { id: 'lim_2', orgId: 'acme', targetKind: 'unit', targetId: 'eng', window: 'monthly', hardMicros: 50_000_000, anchorAt: '2026-11-01T00:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z' },
    ],
    rateLimits: [{ id: 'rate_1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'batch', rpm: 100, tpm: 200_000, createdAt: '2026-11-18T00:00:00.000Z' }],
    exceptions: [],
  },
  contentDigest: DIGEST,
}

const hoisted = vi.hoisted(() => ({
  getBudgets: vi.fn(),
  getBudgetConsumption: vi.fn(),
  getBudgetSnapshot: vi.fn(),
  verifyBudgetSnapshot: vi.fn(),
}))

hoisted.getBudgets.mockImplementation(async () => ({
  version: 7,
  tags: [],
  limits: [],
  rateLimits: [],
  exceptions: [],
  units: [],
}))
hoisted.getBudgetConsumption.mockImplementation(async () => ({ entries: [], computedAt: new Date().toISOString(), timezone: 'UTC' }))
hoisted.getBudgetSnapshot.mockImplementation(async () => signed)
hoisted.verifyBudgetSnapshot.mockImplementation(async () => verified)

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getBudgets: hoisted.getBudgets,
    getBudgetConsumption: hoisted.getBudgetConsumption,
    getBudgetSnapshot: hoisted.getBudgetSnapshot,
    verifyBudgetSnapshot: hoisted.verifyBudgetSnapshot,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({ tab: 'tree' }),
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

// Read-only in this panel: no budget:write capability, and no edit is offered.
const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['viewer'] },
  scope: { orgId: 'acme' },
  roles: ['viewer'],
  capabilities: ['budget:read'],
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Budgets />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** A readout's value, found by its label. */
function readout(panel: HTMLElement, label: string): string {
  return within(panel).getByText(label).parentElement?.textContent ?? ''
}

describe('the budget snapshot panel', () => {
  it('renders the signed version, compile time, counts and a stable content digest', async () => {
    renderScreen()
    const panel = await screen.findByRole('region', { name: 'Snapshot' })
    await waitFor(() => expect(readout(panel, 'Compiled at')).toContain(signed.snapshot.compiledAt.slice(0, 16).replace('T', ' ')))

    expect(readout(panel, 'Version')).toContain('7')
    expect(readout(panel, 'Total limits')).toContain('2')
    expect(readout(panel, 'Org unit limits')).toBeDefined()
    expect(readout(panel, 'Budget tag limits')).toBeDefined()
    expect(readout(panel, 'Exceptions')).toBeDefined()
    expect(readout(panel, 'Rate limits')).toContain('1')
    expect(readout(panel, 'Content digest')).toContain(DIGEST.slice(0, 12))
    expect(panel.textContent).toContain('aifudogs budgets sync')
    expect(hoisted.getBudgetSnapshot).toHaveBeenCalled()
  })

  it('reports a verified content digest with its generation and counts', async () => {
    renderScreen()
    const panel = await screen.findByRole('region', { name: 'Snapshot' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Verify' }))

    expect(await within(panel).findByText('Verified')).toBeDefined()
    expect(panel.textContent).toContain('generation 7')
    expect(panel.textContent).toContain('2 limits')
    expect(panel.textContent).toContain('1 rate limits')
    expect(panel.textContent).toContain(DIGEST.slice(0, 12))
    expect(hoisted.verifyBudgetSnapshot).toHaveBeenCalledTimes(1)
  })

  it('names a content check that failed with the server reason', async () => {
    hoisted.verifyBudgetSnapshot.mockResolvedValueOnce({
      ok: false,
      reason: 'content digest mismatch',
      generation: 7,
      counts: verified.counts,
      contentDigest: DIGEST,
    })
    renderScreen()
    const panel = await screen.findByRole('region', { name: 'Snapshot' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Verify' }))

    expect(await within(panel).findByText('Verification failed')).toBeDefined()
    expect(panel.textContent).toContain('content digest mismatch')
    expect(panel.textContent).not.toContain('Verified')
  })

  it('surfaces a refused verification call instead of a fake success', async () => {
    hoisted.verifyBudgetSnapshot.mockRejectedValueOnce(new ApiError(501, 'invalid_request', 'budgets are not configured on this control plane'))
    renderScreen()
    const panel = await screen.findByRole('region', { name: 'Snapshot' })
    fireEvent.click(within(panel).getByRole('button', { name: 'Verify' }))

    expect(await within(panel).findByText('Verify failed')).toBeDefined()
    expect(panel.textContent).toContain('budgets are not configured on this control plane')
    expect(panel.textContent).not.toContain('Verified')
  })
})
