// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/** Change credential: the checklist, the confirmation and the one write. */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Credential } from '../src/screens/Credential.tsx'
import type { Session } from '../src/lib/api.ts'

const hoisted = vi.hoisted(() => ({
  readCredential: vi.fn(),
  changeCredential: vi.fn(),
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    readCredential: hoisted.readCredential,
    changeCredential: hoisted.changeCredential,
  }
})

const session: Session = {
  subject: { principalId: 'admin', principalType: 'user', scope: { orgId: 'acme' }, roles: [] },
  scope: { orgId: 'acme' },
  roles: [],
  capabilities: ['*'],
}

function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Credential />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

beforeAll(() => {
  hoisted.readCredential.mockResolvedValue({ principalId: 'admin', hasCredential: false })
  hoisted.changeCredential.mockResolvedValue({
    principalId: 'admin',
    hasCredential: true,
    updatedAt: '2026-11-26T10:00:00.000Z',
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('the Change credential screen', () => {
  it('shows the first-run state and keeps Save disabled until the rules hold', async () => {
    renderScreen()
    expect(await screen.findByText(/No local credential is stored/)).toBeTruthy()
    expect(screen.getByText('At most 32 characters')).toBeDefined()
    const reset = screen.getByRole('button', { name: /Reset/ })
    expect(reset.className).toContain('btn--primary')
    expect(reset.querySelector('svg')).not.toBeNull()
    expect(screen.getByLabelText('New credential').closest('.credential-fields')).not.toBeNull()
    expect(screen.getByText('The credential must have:').closest('.credential-guidance')).not.toBeNull()

    const save = screen.getByRole('button', { name: /Save credential/ }) as HTMLButtonElement
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('New credential'), { target: { value: 'password' } })
    fireEvent.change(screen.getByLabelText('Confirm credential'), { target: { value: 'different' } })
    expect(screen.getByText(/The confirmation does not match/)).toBeDefined()
    expect(save.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('New credential'), { target: { value: 'Correct-Horse-9!' } })
    fireEvent.change(screen.getByLabelText('Confirm credential'), { target: { value: 'Correct-Horse-9!' } })
    expect(save.disabled).toBe(false)
  })

  it('submits the credential and reports the stored hash', async () => {
    renderScreen()
    await screen.findByText(/No local credential is stored/)

    fireEvent.change(screen.getByLabelText('New credential'), { target: { value: 'Correct-Horse-9!' } })
    fireEvent.change(screen.getByLabelText('Confirm credential'), { target: { value: 'Correct-Horse-9!' } })
    fireEvent.click(screen.getByRole('button', { name: /Save credential/ }))

    await waitFor(() => expect(hoisted.changeCredential).toHaveBeenCalledWith('Correct-Horse-9!', 'Correct-Horse-9!'))
    expect(await screen.findByText('Console credential updated')).toBeTruthy()
    expect((screen.getByLabelText('New credential') as HTMLInputElement).value).toBe('')
  })
})
