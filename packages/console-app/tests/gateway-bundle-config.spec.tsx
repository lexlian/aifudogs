// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { GatewayBundleConfig } from '../src/screens/GatewayBundleConfig.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { Session } from '../src/lib/api.ts'

/**
 * The Gateway bundle config screen: one signed envelope, an append-only
 * history with a CAS-guarded rollback, a draft composer that validates before
 * it approves and activates. These cases exercise
 * the console's rendering, gating and submitted input; the server owns the
 * signature and the capability decision.
 */

const envelope = {
  formatVersion: 1,
  version: 7,
  generation: 'sha256:GEN',
  compiledAt: '2026-11-24T10:00:00.000Z',
  kid: 'kid-alpha',
  signature: 'ed25519:SIG',
  sections: {
    deploymentConfig: { status: 'present', digest: 'sha256:DC', applyClass: 'restart' },
    accessPolicy: { status: 'present', digest: 'sha256:AP', applyClass: 'live' },
    budget: { status: 'unchanged', digest: 'sha256:BU', applyClass: 'live' },
    modelRegistry: { status: 'present', digest: 'sha256:MR', applyClass: 'live' },
    priceCatalog: { status: 'absent', digest: 'sha256:PC', applyClass: 'refresh', reason: 'feed unreachable' },
  },
}

const versions = [
  { version: 6, state: 'active', createdAt: '2026-11-23T10:00:00.000Z', authoredBy: 'u.ada' },
  {
    version: 7,
    state: 'active',
    reason: 'rollout after feed recovery',
    authoredBy: 'u.ada',
    confirmedBy: 'u.ops',
    derivedFrom: 6,
    createdAt: '2026-11-24T09:00:00.000Z',
    activatedAt: '2026-11-24T10:00:00.000Z',
  },
  { version: 8, state: 'draft', createdAt: '2026-11-24T11:00:00.000Z', authoredBy: 'u.ada' },
]

const hoisted = vi.hoisted(() => ({
  envelope: null as unknown,
  versions: [] as typeof versions,
  approvals: [] as unknown[],
  document: null as unknown,
  validation: { ok: true } as { ok: boolean; issues?: Array<{ code: string; message: string; section?: string }> },
  mode: { strictVersionMode: true, source: 'bootstrap', locked: false, deployEnv: 'test' } as Record<string, unknown>,
  getGatewayBundle: vi.fn(),
  getBundlePublishMode: vi.fn(),
  setBundlePublishMode: vi.fn(),
  publishGatewayBundle: vi.fn(),
  listGatewayBundleVersions: vi.fn(),
  listGatewayBundleApprovals: vi.fn(),
  getGatewayBundleVersion: vi.fn(),
  createGatewayBundleDraft: vi.fn(),
  validateGatewayBundleVersion: vi.fn(),
  approveGatewayBundleVersion: vi.fn(),
  activateGatewayBundleVersion: vi.fn(),
  rollbackGatewayBundleVersion: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getGatewayBundle: hoisted.getGatewayBundle,
    getBundlePublishMode: hoisted.getBundlePublishMode,
    setBundlePublishMode: hoisted.setBundlePublishMode,
    publishGatewayBundle: hoisted.publishGatewayBundle,
    listGatewayBundleVersions: hoisted.listGatewayBundleVersions,
    listGatewayBundleApprovals: hoisted.listGatewayBundleApprovals,
    getGatewayBundleVersion: hoisted.getGatewayBundleVersion,
    createGatewayBundleDraft: hoisted.createGatewayBundleDraft,
    validateGatewayBundleVersion: hoisted.validateGatewayBundleVersion,
    approveGatewayBundleVersion: hoisted.approveGatewayBundleVersion,
    activateGatewayBundleVersion: hoisted.activateGatewayBundleVersion,
    rollbackGatewayBundleVersion: hoisted.rollbackGatewayBundleVersion,
  }
})

// `Dialog` rides on the native dialog element, which jsdom does not implement.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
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
const reader: Session = { ...admin, roles: [], capabilities: ['policy:read'] }

function renderScreen(session: Session = admin): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <GatewayBundleConfig />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** The composer always starts from a successful draft so the later steps can run. */
async function draftReady(): Promise<void> {
  fireEvent.change(await screen.findByLabelText('Managed document (JSON or YAML)'), {
    target: { value: '{"guardrail":{"mode":"monitor"}}' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))
  await waitFor(() => expect(screen.getByText('Draft version')).toBeTruthy())
  // TanStack appends its mutation context as a second mutationFn argument.
  expect(hoisted.createGatewayBundleDraft.mock.calls[0]![0]).toEqual({ document: { guardrail: { mode: 'monitor' } } })
}

/** The history row whose first cell is the given version. */
function historyRow(history: HTMLElement, version: string): HTMLElement {
  const row = [...history.querySelectorAll('tbody tr')].find(node => node.querySelector('td')?.textContent?.trim() === version)
  if (row === undefined) throw new Error(`no history row for version ${version}`)
  return row as HTMLElement
}

async function rollbackDialog(): Promise<HTMLElement> {
  const buttons = await screen.findAllByRole('button', { name: 'Roll back' })
  fireEvent.click(buttons[0]!)
  const heading = await screen.findByRole('heading', { name: 'Roll back bundle' })
  return heading.closest('dialog')!
}

describe('the Gateway bundle config screen', () => {
  beforeEach(() => {
    hoisted.envelope = envelope
    hoisted.versions = versions
    hoisted.approvals = [{ version: 8, principalId: 'u.approver', role: 'admin', reason: 'reviewed', at: '2026-11-24T11:30:00.000Z' }]
    hoisted.document = { sections: { deploymentConfig: { status: 'present' } } }
    hoisted.validation = { ok: true }
    hoisted.mode = { strictVersionMode: true, source: 'bootstrap', locked: false, deployEnv: 'test' }
    hoisted.getGatewayBundle.mockImplementation(async () => hoisted.envelope)
    hoisted.getBundlePublishMode.mockImplementation(async () => hoisted.mode)
    hoisted.setBundlePublishMode.mockImplementation(async (strictVersionMode: boolean) => ({
      ...hoisted.mode, strictVersionMode, source: 'override',
    }))
    hoisted.publishGatewayBundle.mockResolvedValue({ ok: true, activeVersion: 9, generation: 'sha256:9' })
    hoisted.listGatewayBundleVersions.mockImplementation(async () => hoisted.versions)
    hoisted.listGatewayBundleApprovals.mockImplementation(async () => hoisted.approvals)
    hoisted.getGatewayBundleVersion.mockImplementation(async () => hoisted.document)
    hoisted.createGatewayBundleDraft.mockResolvedValue({ version: 8, state: 'draft' })
    hoisted.validateGatewayBundleVersion.mockImplementation(async () => hoisted.validation)
    hoisted.approveGatewayBundleVersion.mockResolvedValue({ version: 8, principalId: 'u.approver', at: '2026-11-24T11:30:00.000Z' })
    hoisted.activateGatewayBundleVersion.mockResolvedValue({ ok: true, activeVersion: 8 })
    hoisted.rollbackGatewayBundleVersion.mockResolvedValue({ ok: true, activeVersion: 6, derivedFrom: 6 })
  })

  it('renders the signed envelope and the five named section statuses without a title band', async () => {
    renderScreen()
    expect(await screen.findByRole('region', { name: 'Current bundles' })).toBeTruthy()
    // The rail owns the visible name; the hidden h1 is the document outline.
    expect(screen.getByRole('heading', { level: 1, name: 'Gateway bundle' }).classList.contains('visually-hidden')).toBe(true)
    expect(document.querySelector('.pagehead__title')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'Gateway bundle', level: 2 })).toBeNull()

    const current = screen.getByRole('region', { name: 'Current bundles' })
    expect(await within(current).findByText('sha256:GEN')).toBeTruthy()
    expect(within(current).getByText('kid-alpha')).toBeTruthy()
    for (const name of ['DeploymentConfigBundle', 'AccessPolicyBundle', 'BudgetBundle', 'ModelRegistryBundle', 'PriceCatalogBundle']) {
      expect(within(current).getByText(name)).toBeTruthy()
    }
    expect(within(current).getAllByText('present').length).toBe(3)
    expect(within(current).getByText('unchanged')).toBeTruthy()
    expect(within(current).getByText('absent')).toBeTruthy()
    expect(within(current).getByText('feed unreachable')).toBeTruthy()
  })

  it('shows plain version numbers and no footer in Version history', async () => {
    renderScreen()
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(3))
    const versions = [...history.querySelectorAll('tbody tr td:first-child')].map(cell => cell.textContent?.trim())
    expect(versions).toEqual(['6', '7', '8'])
    expect(history.querySelector('.region__foot')).toBeNull()
  })

  it('shortens long digests in the Current bundles list while keeping the full value on hover', async () => {
    const fullDigest = `sha256:${'a'.repeat(60)}cdef`
    const fullGeneration = `sha256:${'b'.repeat(64)}`
    hoisted.envelope = {
      ...envelope,
      generation: fullGeneration,
      sections: {
        ...envelope.sections,
        deploymentConfig: { ...envelope.sections.deploymentConfig, digest: fullDigest },
        accessPolicy: { ...envelope.sections.accessPolicy, digest: undefined },
      },
    }
    renderScreen()
    const current = await screen.findByRole('region', { name: 'Current bundles' })
    const digest = await within(current).findByText('sha256:aaaaaa...cdef')
    expect(digest.getAttribute('title')).toBe(fullDigest)
    const generation = within(current).getByText('sha256:bbbbbb...bbbb')
    expect(generation.getAttribute('title')).toBe(fullGeneration)
    // A digest that already fits is left verbatim; a missing one stays named.
    expect(within(current).getByText('sha256:MR')).toBeTruthy()
    const accessRow = within(current).getByText('AccessPolicyBundle').closest('tr')!
    expect(accessRow.querySelector('td.u-mono')?.textContent).toBe('—')
  })


  it('gives a 501 current bundle its own not-configured state', async () => {
    hoisted.getGatewayBundle.mockRejectedValue(new ApiError(501, 'not_configured', 'no gateway config bundle is active'))
    renderScreen()
    expect(await screen.findByText('the current bundle is not configured')).toBeTruthy()
    expect(screen.getByText('no gateway config bundle is active')).toBeTruthy()
  })

  it('names a 403 read as a capability refusal, not an empty bundle', async () => {
    hoisted.listGatewayBundleVersions.mockRejectedValue(new ApiError(403, 'forbidden', 'policy:read required'))
    renderScreen()
    expect(await screen.findByText('the bundle history is not available to your session')).toBeTruthy()
    expect(screen.getByText('needs policy:read')).toBeTruthy()
  })

  it('hides the draft workflow and publishes a managed document when strict mode is off', async () => {
    hoisted.mode = { strictVersionMode: false, source: 'override', locked: false, deployEnv: 'dev' }
    renderScreen()
    // Wait for the mode query: the switch exists while loading but is off.
    const strictSwitch = await screen.findByRole('switch', { name: 'Strict versioning', checked: false })
    expect(strictSwitch).toBeDefined()
    await waitFor(() => expect((strictSwitch as HTMLInputElement).disabled).toBe(false))
    // The old half-width Publishing mode region is gone; the switch sits on Current bundles.
    expect(screen.queryByRole('region', { name: 'Publishing mode' })).toBeNull()
    const current = screen.getByRole('region', { name: 'Current bundles' })
    expect(within(current).getByRole('switch', { name: 'Strict versioning' })).toBe(strictSwitch)
    expect(screen.queryByRole('button', { name: 'Create draft' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Validate' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Activate' })).toBeNull()
    expect(screen.getByText('Strict version mode is off')).toBeDefined()

    fireEvent.change(screen.getByLabelText('Managed document (JSON or YAML)'), {
      target: { value: '{"maxAttempts":4}' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Publish now' }))
    await waitFor(() => expect(hoisted.publishGatewayBundle).toHaveBeenCalledWith({
      document: { maxAttempts: 4 },
      reason: 'strictVersionMode=off console publish',
    }))
    expect(await screen.findByText(/Version 9 is active/)).toBeTruthy()
  })

  it('switches strict version mode and respects the prod lock', async () => {
    renderScreen()
    fireEvent.click(await screen.findByRole('switch', { name: 'Strict versioning', checked: true }))
    await waitFor(() => expect(hoisted.setBundlePublishMode).toHaveBeenCalledWith(false))

    hoisted.mode = { strictVersionMode: true, source: 'prod-locked', locked: true, deployEnv: 'prod' }
    cleanup()
    renderScreen()
    const locked = await screen.findByRole('switch', { name: 'Strict versioning', checked: true })
    expect(locked.hasAttribute('disabled')).toBe(true)
    expect(locked.getAttribute('title')).toBe('prod requires the reviewed flow')
  })

  it('names the last refused auto-publish', async () => {
    hoisted.mode = {
      strictVersionMode: false,
      source: 'override',
      locked: false,
      deployEnv: 'test',
      lastAutoPublishRefusal: { at: '2026-11-25T10:00:00.000Z', code: 'price_write_frozen', reason: 'writes are frozen' },
    }
    renderScreen()
    expect(await screen.findByText(/The last auto-publish was refused/)).toBeDefined()
    expect(screen.getByText(/price_write_frozen — writes are frozen/)).toBeDefined()
  })


  it('gates history rollback on policy:write and sends a typed reason with the CAS token', async () => {
    renderScreen(reader)
    const disabled = await screen.findAllByRole('button', { name: 'Roll back' })
    expect(disabled.length).toBeGreaterThan(0)
    expect(disabled[0]!.hasAttribute('disabled')).toBe(true)
    expect(disabled[0]!.getAttribute('title')).toBe('needs policy:write')
  })

  it('gates history validate and activate on policy:write', async () => {
    renderScreen(reader)
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(3))
    const draftRow = historyRow(history, '8')
    for (const name of ['Validate', 'Activate', 'Roll back']) {
      const button = within(draftRow).getByRole('button', { name })
      expect(button.hasAttribute('disabled')).toBe(true)
      expect(button.getAttribute('title')).toBe('needs policy:write')
    }
  })

  it('validates a draft from its history row without a composer draft', async () => {
    renderScreen()
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(3))
    const draftRow = historyRow(history, '8')
    const validate = within(draftRow).getByRole('button', { name: 'Validate' })
    expect(validate.hasAttribute('disabled')).toBe(false)
    fireEvent.click(validate)
    await waitFor(() => expect(hoisted.validateGatewayBundleVersion).toHaveBeenCalledWith(8))
    expect(await screen.findByText('The shared validator accepted the draft; it can be approved and activated.')).toBeTruthy()
  })

  it('keeps a history row closed to activation until it is validated', async () => {
    renderScreen()
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(3))
    const draftRow = historyRow(history, '8')
    const activate = within(draftRow).getByRole('button', { name: 'Activate' })
    expect(activate.hasAttribute('disabled')).toBe(true)
    expect(activate.getAttribute('title')).toBe('validate this version first')
    // An active row is neither re-validated nor re-activated from history.
    const activeRow = historyRow(history, '6')
    expect(within(activeRow).getByRole('button', { name: 'Validate' }).getAttribute('title')).toBe('this version is already active')
    expect(within(activeRow).getByRole('button', { name: 'Activate' }).getAttribute('title')).toBe('this version is already active')
  })

  it('does not publish an older validated version as a forward activation', async () => {
    hoisted.versions = [
      ...versions,
      { version: 5, state: 'validated', createdAt: '2026-11-22T10:00:00.000Z', authoredBy: 'u.ada' },
    ]
    renderScreen()
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(4))
    const olderRow = historyRow(history, '5')
    const activate = within(olderRow).getByRole('button', { name: 'Activate' })
    // A lower version is refused by every data plane as stale; rollback
    // republishes the sections under a fresh version instead.
    expect(activate.hasAttribute('disabled')).toBe(true)
    expect(activate.getAttribute('title')).toBe('older than the active version; roll back to republish it')
  })

  it('activates a validated history row with a typed reason and the CAS token', async () => {
    hoisted.versions = [
      ...versions,
      { version: 9, state: 'validated', createdAt: '2026-11-24T12:00:00.000Z', authoredBy: 'u.ada' },
    ]
    hoisted.activateGatewayBundleVersion.mockResolvedValue({ ok: true, activeVersion: 9 })
    renderScreen()
    const history = await screen.findByRole('region', { name: 'Version history' })
    await waitFor(() => expect(history.querySelectorAll('tbody tr')).toHaveLength(4))
    const row = historyRow(history, '9')
    fireEvent.click(within(row).getByRole('button', { name: 'Activate' }))

    const heading = await screen.findByRole('heading', { name: 'Activate bundle' })
    const dialog = heading.closest('dialog')!
    const submit = within(dialog).getByRole('button', { name: 'Activate' })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Type a reason to activate'), { target: { value: 'promote the validated row' } })
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
    fireEvent.click(submit)
    await waitFor(() => expect(hoisted.activateGatewayBundleVersion).toHaveBeenCalledWith(9, {
      expectedActive: 7,
      reason: 'promote the validated row',
    }))
    expect(await screen.findByText(/Version 9 is active/)).toBeTruthy()
  })

  it('rolls back with the active version as the compare-and-swap token', async () => {
    renderScreen()
    const dialog = await rollbackDialog()
    const submit = within(dialog).getByRole('button', { name: 'Roll back' })
    expect(submit.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Type a reason to roll back'), { target: { value: 'bad deploy' } })
    await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false))
    fireEvent.click(submit)
    await waitFor(() => expect(hoisted.rollbackGatewayBundleVersion).toHaveBeenCalledWith(6, { expectedActive: 7, reason: 'bad deploy' }))
    expect(await screen.findByText(/Version 6 was restored/)).toBeTruthy()
  })

  it('compiles a pasted JSON document, then validates, approves and activates it', async () => {
    renderScreen()
    await draftReady()

    const composer = screen.getByRole('region', { name: 'Draft composer' })
    fireEvent.click(within(composer).getByRole('button', { name: 'Validate' }))
    await waitFor(() => expect(hoisted.validateGatewayBundleVersion).toHaveBeenCalledWith(8))
    expect(await screen.findByText('The shared validator accepted the draft; it can be approved and activated.')).toBeTruthy()
    // The approval's reason is optional, but the approver's role is echoed.
    fireEvent.change(within(composer).getByLabelText('Approver role (optional)'), { target: { value: 'admin' } })
    fireEvent.click(within(composer).getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(hoisted.approveGatewayBundleVersion).toHaveBeenCalledWith(8, { role: 'admin' }))

    const activate = within(composer).getByRole('button', { name: 'Activate' })
    expect(activate.hasAttribute('disabled')).toBe(true)
    fireEvent.change(within(composer).getByLabelText('Activation reason'), { target: { value: 'restore the price feed' } })
    await waitFor(() => expect(activate.hasAttribute('disabled')).toBe(false))
    fireEvent.click(activate)
    await waitFor(() => expect(hoisted.activateGatewayBundleVersion).toHaveBeenCalledWith(8, { expectedActive: 7, reason: 'restore the price feed' }))
    expect(await screen.findByText(/Version 8 is active/)).toBeTruthy()
  })

  it('accepts an indented YAML subset and reports an unsupported shorthand by name', async () => {
    renderScreen()
    fireEvent.change(await screen.findByLabelText('Managed document (JSON or YAML)'), {
      target: { value: '# managed config\nguardrail:\n  mode: monitor\nretry:\n  maxAttempts: 2\ntrustedProxies:\n  - 127.0.0.1\n' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))
    await waitFor(() => expect(hoisted.createGatewayBundleDraft.mock.calls[0]![0]).toEqual({
      document: { guardrail: { mode: 'monitor' }, retry: { maxAttempts: 2 }, trustedProxies: ['127.0.0.1'] },
    }))

    fireEvent.change(screen.getByLabelText('Managed document (JSON or YAML)'), { target: { value: 'guardrail: {mode: monitor}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))
    expect(await screen.findByText('The managed document could not be read')).toBeTruthy()
    expect(screen.getByText(/flow collections, block scalars, anchors and tags are not supported/)).toBeTruthy()
  })

  it('clones a version through the from input instead of pasting a document', async () => {
    renderScreen()
    fireEvent.change(await screen.findByLabelText('Clone version'), { target: { value: '6' } })
    fireEvent.click(screen.getByRole('button', { name: 'Clone version' }))
    await waitFor(() => expect(hoisted.createGatewayBundleDraft.mock.calls[0]![0]).toEqual({ from: 6 }))
  })

  it('shows the validator diagnostics and refuses activation until they are addressed', async () => {
    hoisted.validation = {
      ok: false,
      issues: [{ code: 'missing_section', message: 'accessPolicy is absent', section: 'accessPolicy' }],
    }
    renderScreen()
    await draftReady()
    const composer = screen.getByRole('region', { name: 'Draft composer' })
    fireEvent.click(within(composer).getByRole('button', { name: 'Validate' }))
    expect(await screen.findByText('The validator refused the draft')).toBeTruthy()
    expect(screen.getByText(/accessPolicy is absent/)).toBeTruthy()
    expect(within(composer).getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(true)
    expect(within(composer).getByRole('button', { name: 'Activate' }).hasAttribute('disabled')).toBe(true)
  })

  it('names a CAS conflict and a typed 400 refusal with distinct callouts', async () => {
    renderScreen()
    await draftReady()
    const composer = screen.getByRole('region', { name: 'Draft composer' })
    hoisted.validateGatewayBundleVersion.mockResolvedValue({ ok: true })
    fireEvent.click(within(composer).getByRole('button', { name: 'Validate' }))
    await waitFor(() => expect(within(composer).getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(false))

    hoisted.activateGatewayBundleVersion.mockRejectedValueOnce(new ApiError(409, 'version_conflict', 'active version changed'))
    fireEvent.change(within(composer).getByLabelText('Activation reason'), { target: { value: 'rollout' } })
    fireEvent.click(within(composer).getByRole('button', { name: 'Activate' }))
    expect(await screen.findByText('The active bundle changed while you were editing')).toBeTruthy()

    hoisted.createGatewayBundleDraft.mockRejectedValueOnce(
      new ApiError(400, 'invalid_request', 'price writes are frozen', { code: 'price_write_frozen' }),
    )
    fireEvent.click(screen.getByRole('button', { name: 'Create draft' }))
    expect(await screen.findByText('Price writes are frozen for this organization')).toBeTruthy()
  })

  it('shows the redacted version document when a history row is inspected', async () => {
    renderScreen()
    const inspect = await screen.findAllByRole('button', { name: 'Inspect' })
    fireEvent.click(inspect[0]!)
    const heading = await screen.findByRole('heading', { name: 'Bundle version 6' })
    const dialog = heading.closest('dialog')!
    await waitFor(() => expect(within(dialog).getByText(/"status": "present"/)).toBeTruthy())
    expect(hoisted.getGatewayBundleVersion).toHaveBeenCalledWith(6, expect.anything())
  })
})
