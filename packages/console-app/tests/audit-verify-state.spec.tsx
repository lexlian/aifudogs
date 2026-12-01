// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { Audit } from '../src/screens/Audit.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { AuditVerification, Session } from '../src/lib/api.ts'

/**
 * The Audit screen's verification boundary.
 *
 * The console has no read endpoint for the live chain/anchor state, so before
 * a click the screen must state the two preconditions and withhold any green
 * badge. A 501 must name both missing conditions and the exact config next
 * step; the honest 403 and generic-error branches must stay intact.
 */

const verdict: AuditVerification = {
  chainId: 'default',
  valid: true,
  integrity: 'verified',
  truncation: 'none',
  checked: 12,
  head: { seq: 12, hash: 'abcdef0123456789' },
  checkpoint: {
    seq: 12,
    at: '2026-11-19T00:00:00.000Z',
    anchor: 'checkpoint',
    signatureVerified: true,
  },
  checkpointAgeSec: 42,
}

/** An intact chain with no published anchor: integrity is green, the verdict is not. */
const unanchored: AuditVerification = {
  chainId: 'default',
  valid: false,
  integrity: 'verified',
  truncation: 'unknown',
  checked: 12,
  head: { seq: 12, hash: 'abcdef0123456789' },
  checkpoint: null,
  warning: 'no checkpoint is published for this chain; tail truncation cannot be detected',
}

/** An empty, unanchored check: no link or head was returned to verify or copy. */
const emptyUnanchored: AuditVerification = {
  ...unanchored,
  checked: 0,
  head: null,
}

/** An intact chain whose only anchor is a local copy: diagnostic, not a pass. */
const noWitness: AuditVerification = {
  chainId: 'default',
  valid: false,
  integrity: 'verified',
  truncation: 'unknown',
  checked: 12,
  head: { seq: 12, hash: 'abcdef0123456789' },
  checkpoint: {
    seq: 12,
    at: '2026-11-19T00:00:00.000Z',
    anchor: 'checkpoint',
    signatureVerified: true,
  },
  reason: 'no-witness',
  warning: 'the anchor is a local-only copy with no independent witness; it cannot yield a valid verdict',
}

/** A request-pinned head: reported, but never a valid anchor. */
const requestPin: AuditVerification = {
  chainId: 'default',
  valid: false,
  integrity: 'verified',
  truncation: 'unknown',
  checked: 12,
  head: { seq: 12, hash: 'abcdef0123456789' },
  checkpoint: {
    seq: 12,
    at: '2026-11-19T00:00:00.000Z',
    anchor: 'request',
    signatureVerified: false,
  },
  reason: 'unauthenticated-anchor',
  warning: 'a request-pinned head is diagnostic only and cannot anchor a valid verdict',
}

const hoisted = vi.hoisted(() => ({
  verifyAudit: vi.fn(),
  getUsage: vi.fn(),
  queryAudit: vi.fn(),
  exportAuditPack: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    verifyAudit: hoisted.verifyAudit,
    getUsage: hoisted.getUsage,
    queryAudit: hoisted.queryAudit,
    exportAuditPack: hoisted.exportAuditPack,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
  }
})

beforeAll(() => {
  // jsdom has no crypto.randomUUID or object-URL factory; both are used by the
  // per-view audit token and the ZIP download.
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    value: { randomUUID: () => 'view_test' },
  })
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:test' })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => undefined })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

beforeEach(() => {
  hoisted.verifyAudit.mockResolvedValue(verdict)
  hoisted.getUsage.mockResolvedValue({
    count: 3,
    createdAt: '2026-11-01T09:12:00.000Z',
    updatedAt: '2026-11-20T07:45:00.000Z',
    sizeBytes: 2_516_582,
  })
  hoisted.queryAudit.mockResolvedValue({ entries: [], count: 0, chainId: 'inference' })
  hoisted.exportAuditPack.mockResolvedValue({
    format: 'zip', filename: 'audit-pack.zip', base64: 'cGFjaw==', bytes: 4,
    records: 3, signed: true, kid: 'k', window: 'last 10 records',
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const admin: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

function renderScreen(): { container: HTMLElement } {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={admin}>
        <Audit />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

describe('the Audit screen check state', () => {
  const noDevCopy = (text: string): void => {
    expect(text).not.toContain('audit.checkpoint.enabled')
    expect(text).not.toContain('controlPlane.audit.chains')
    expect(text).not.toContain('unsigned: true')
    expect(text).not.toContain('test-client')
    expect(text).not.toContain('prev-hash')
  }

  it('shows the usage ledger first, with its row bounds and no unavailable state', async () => {
    const { container } = renderScreen()
    expect(await screen.findByRole('region', { name: 'Usage ledger' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Inference chain' })).toBeTruthy()
    const regions = [...container.querySelectorAll('section.region')].map(section => section.getAttribute('aria-label'))
    expect(regions).toEqual(['Usage ledger', 'Inference chain'])
    expect(await screen.findByText('Ledger rows')).toBeTruthy()
    expect(screen.getByText('Usage ledger size')).toBeTruthy()
    expect(screen.getByText('2.4 MB')).toBeTruthy()
    const text = container.textContent ?? ''
    expect(text).toContain('Created')
    expect(text).toContain('Last updated')
    expect(text).toContain('2026-11-01 09:12')
    expect(text).toContain('2026-11-20 07:45')
    expect(text).not.toContain('not recorded')
    expect(text).not.toContain('Chain verification unavailable')
    expect(text).not.toContain('Integrity verified')
    noDevCopy(text)
  })


  it('shows the configured chain id before verification', async () => {
    renderScreen()
    await screen.findByRole('region', { name: 'Inference chain' })
    await waitFor(() => expect(screen.getByText('inference')).toBeTruthy())
    // No value is missing here: assert the shared MissingValue marker, not the
    // old bare-dash spelling, is absent.
    expect(screen.queryByLabelText('not reported')).toBeNull()
  })

  it('drives the Verify action through the shared BusyButton', async () => {
    renderScreen()
    const verify = await screen.findByRole('button', { name: 'Verify now' })
    expect(verify.getAttribute('aria-busy')).toBe('false')
    expect(verify.querySelector('svg')).not.toBeNull()
  })

  it('keeps the pre-check state short and shows no green pass', async () => {
    const { container } = renderScreen()
    expect(await screen.findByText('Verification has not run')).toBeTruthy()
    expect(await screen.findByText('No verifications recorded yet')).toBeTruthy()

    const text = container.textContent ?? ''
    expect(text).toContain('No check has run in this session')
    expect(text).not.toContain('Integrity verified')
    expect(text).not.toContain('Tail truncation none')
    noDevCopy(text)
  })

  it('lists recorded checks with their time and result', async () => {
    hoisted.queryAudit.mockResolvedValueOnce({
      count: 2,
      entries: [
        {
          seq: 2, orgId: 'acme', requestId: 'req_2', actor: 'user:me',
          action: 'audit:verify:audit', target: 'acme', scope: 'acme',
          outcome: 'allow', at: '2026-11-20T10:00:00.000Z',
          payload: JSON.stringify({ valid: false, integrity: 'verified', truncation: 'unknown', reason: 'no-witness' }),
        },
        {
          seq: 1, orgId: 'acme', requestId: 'req_1', actor: 'user:me',
          action: 'audit:verify:audit', target: 'acme', scope: 'acme',
          outcome: 'error', at: '2026-11-19T10:00:00.000Z',
          payload: JSON.stringify({ detail: 'the verifier blew up' }),
        },
      ],
    })
    const { container } = renderScreen()
    expect(await screen.findByText('Previous checks')).toBeTruthy()
    expect(await screen.findByText('not verified (no witness)')).toBeTruthy()
    expect(screen.getByText('failed')).toBeTruthy()
    const text = container.textContent ?? ''
    expect(text).toContain('2026-11-20 10:00')
    expect(hoisted.queryAudit).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'audit:verify:audit', limit: 6 }),
      expect.anything(),
      'view_view_test',
    )
  })

  it('names the unavailable state on a 501 without config instructions', async () => {
    hoisted.verifyAudit.mockRejectedValueOnce(
      new ApiError(501, 'not_configured', 'no audit chain is configured for verification'),
    )
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('No audit chain is configured')).toBeTruthy()
    const text = container.textContent ?? ''
    expect(text).toContain('No chain is configured for this control plane')
    expect(text).not.toContain('Integrity verified')
    expect(text).not.toContain('Tail truncation none')
    noDevCopy(text)
  })

  it('keeps the honest forbidden state for a 403', async () => {
    hoisted.verifyAudit.mockRejectedValueOnce(new ApiError(403, 'forbidden', 'denied'))
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('This session may not verify the chain')).toBeTruthy()
    const text = container.textContent ?? ''
    expect(text).toContain('forbidden')
    expect(text).toContain('needs audit:verify')
    expect(text).not.toContain('Integrity verified')
  })

  it('keeps the generic error state with its code', async () => {
    hoisted.verifyAudit.mockRejectedValueOnce(new ApiError(500, 'internal_error', 'the verifier blew up'))
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('The verifier could not answer')).toBeTruthy()
    expect(container.textContent ?? '').toContain('the verifier blew up')
  })

  it('renders a real check summary when the verifier returns evidence', async () => {
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    const integrity = await screen.findByText('Integrity verified · 12 links checked')
    expect(integrity.closest('.chip')?.className).toContain('chip--ok')
    expect(screen.getByText('Tail truncation none').closest('.chip')?.className).toContain('chip--ok')
    const text = container.textContent ?? ''
    expect(text).toContain('Anchor')
    expect(text).toContain('Summary')
    expect(text).not.toContain('Verdict')
  })

  it('renders a non-verified zero-link state while keeping truncation and Copy head distinct', async () => {
    hoisted.verifyAudit.mockResolvedValueOnce(emptyUnanchored)
    hoisted.queryAudit.mockResolvedValue({
      count: 1,
      entries: [{
        seq: 1, orgId: 'acme', requestId: 'req_1', actor: 'user:me',
        action: 'audit:verify:audit', target: 'acme', scope: 'acme',
        outcome: 'allow', at: '2026-11-20T10:00:00.000Z',
        payload: JSON.stringify({ valid: false, integrity: 'verified', truncation: 'unknown', checked: 0, headSeq: null }),
      }],
    })
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    const integrity = await screen.findByText('Integrity not verified · 0 links checked')
    expect(integrity.closest('.chip')?.className).toContain('chip--mute')
    expect(integrity.closest('.chip')?.className).not.toContain('chip--ok')
    expect(container.textContent ?? '').not.toContain('Integrity verified')
    const truncation = screen.getByText('Tail truncation unknown · no checkpoint')
    expect(truncation.closest('.chip')?.className).toContain('chip--warn')
    await waitFor(() => expect(screen.getAllByText('not verified (no anchor)')).toHaveLength(2))
    expect(screen.queryByText('valid')).toBeNull()

    const copy = screen.getByRole('button', { name: 'Copy head' })
    expect(copy.hasAttribute('disabled')).toBe(true)
    expect(copy.getAttribute('title')).toBe('No head in this response — no checkpoint is published')
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled()
  })

  it('shows an intact but unanchored chain as a warning, never a pass or an integrity failure', async () => {
    hoisted.verifyAudit.mockResolvedValueOnce(unanchored)
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('Integrity verified · 12 links checked')).toBeTruthy()
    expect(screen.getByText('Tail truncation unknown · no checkpoint').closest('.chip')?.className).toContain('chip--warn')
    const text = container.textContent ?? ''
    expect(text).toContain('not verified (no anchor)')
    expect(text).toContain('no checkpoint is published')
    expect(text).toContain('Partial check result')
    expect(text).not.toContain('not valid')
    expect(text).not.toContain('Integrity broken')
    expect(text).not.toContain('Verdict')
  })

  it('shows a local-only anchor as a warning with its reason, never a pass', async () => {
    hoisted.verifyAudit.mockResolvedValueOnce(noWitness)
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('Integrity verified · 12 links checked')).toBeTruthy()
    expect(screen.getByText('Tail truncation unknown').closest('.chip')?.className).toContain('chip--warn')
    const text = container.textContent ?? ''
    expect(text).toContain('not verified (no witness)')
    expect(text).toContain('no-witness')
    expect(text).toContain('local-only')
    expect(text).not.toContain('not verified (no anchor)')
  })

  it('shows a request-pinned head as a diagnostic, never a valid anchor', async () => {
    hoisted.verifyAudit.mockResolvedValueOnce(requestPin)
    const { container } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))

    expect(await screen.findByText('Integrity verified · 12 links checked')).toBeTruthy()
    expect(screen.getByText('Tail truncation unknown').closest('.chip')?.className).toContain('chip--warn')
    const text = container.textContent ?? ''
    expect(text).toContain('not verified (unauthenticated pin)')
    expect(text).toContain('unauthenticated-anchor')
    expect(text).toContain('request pin (diagnostic)')
    expect(text).not.toContain('not valid')
  })

  it('exports a signed pack with the chosen window', async () => {
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Export…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Export signed evidence pack' })
    fireEvent.change(within(dialog).getByLabelText('Window'), { target: { value: 'seq' } })
    fireEvent.change(within(dialog).getByLabelText('From seq'), { target: { value: '12' } })
    fireEvent.change(within(dialog).getByLabelText('To seq (optional)'), { target: { value: '20' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download ZIP' }))
    await waitFor(() => expect(hoisted.exportAuditPack).toHaveBeenCalledWith({ from: 12, to: 20 }))
  })

  it('keeps a pinned head check diagnostic and records it', async () => {
    hoisted.verifyAudit.mockResolvedValueOnce(verdict)
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Check pinned head…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Check against a pinned head' })
    fireEvent.change(within(dialog).getByLabelText('Sequence'), { target: { value: '12' } })
    fireEvent.change(within(dialog).getByLabelText('Hash (64 hex characters)'), { target: { value: 'a'.repeat(64) } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check' }))
    await waitFor(() => expect(hoisted.verifyAudit).toHaveBeenCalledWith({ expectedHead: { seq: 12, hash: 'a'.repeat(64) } }))
    expect(await screen.findByText('Pinned-head check — diagnostic only')).toBeTruthy()
  })

  it('copies the head after a check and exports the check history', async () => {
    hoisted.queryAudit.mockResolvedValue({
      count: 1,
      entries: [{
        seq: 1, orgId: 'acme', requestId: 'req_1', actor: 'user:me',
        action: 'audit:verify:audit', target: 'acme', scope: 'acme',
        outcome: 'allow', at: '2026-11-20T10:00:00.000Z',
        payload: JSON.stringify({ valid: true, integrity: 'verified', truncation: 'none' }),
      }],
    })
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Verify now' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy head' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalledWith('abcdef0123456789'))
    expect(await screen.findByRole('button', { name: 'Export check history (CSV)' })).toBeTruthy()
  })
})
