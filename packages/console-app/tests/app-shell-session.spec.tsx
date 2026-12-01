// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The session oracle is the shell's authority. A lost session — an explicit
 * 401 or a stopped control plane whose fetch rejects — drops to the sign-in
 * card, while a broken oracle (500/403/abort) keeps an error page so a healthy
 * session is never disguised as a logout.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiError } from '../src/lib/api.ts'
import { AppShell } from '../src/components/shell/AppShell.tsx'

const hoisted = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSettings: vi.fn(async () => ({ deployEnv: 'prod' })),
  signOut: vi.fn(async () => undefined),
  connected: true,
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return { ...actual, getSession: hoisted.getSession, getSettings: hoisted.getSettings, signOut: hoisted.signOut }
})

vi.mock('../src/app/live.ts', () => ({
  useLiveChannel: () => ({ connected: hoisted.connected, lastEventAt: null }),
}))

vi.mock('../src/app/appearance.ts', () => ({
  THEMES: [],
  useAppearance: () => ({ theme: 'light', setTheme: () => undefined }),
}))

beforeAll(() => {
  const stored = new Map<string, string>()
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, String(value)) },
      removeItem: (key: string) => { stored.delete(key) },
      clear: () => stored.clear(),
    },
  })
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useLocation: ({ select }: { readonly select?: (state: { pathname: string }) => string } = {}) =>
      select === undefined ? { pathname: '/console/overview' } : select({ pathname: '/console/overview' }),
    Outlet: () => null,
    Link: ({ children }: { readonly children?: unknown }) => children,
  }
})

function renderShell(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(
    <QueryClientProvider client={client}>
      <AppShell />
    </QueryClientProvider>,
  )
}

/** Answer the sign-in card's OIDC capability probe. */
function stubOidc(configured: boolean): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async () => ({ ok: true, json: async () => ({ configured }) }))
  vi.stubGlobal('fetch', mock)
  return mock
}

const session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe('the shell session oracle', () => {
  it('shows the sign-in card on an explicit 401', async () => {
    hoisted.getSession.mockRejectedValue(new ApiError(401, 'unauthenticated', 'no session'))
    renderShell()
    expect(await screen.findByText('Sign in')).toBeTruthy()
    expect(screen.queryByText('The session oracle did not answer')).toBeNull()
  })


  it('hides the SSO button when the control plane does not configure OIDC', async () => {
    hoisted.getSession.mockRejectedValue(new ApiError(401, 'unauthenticated', 'no session'))
    const fetchMock = stubOidc(false)
    renderShell()
    expect(await screen.findByText('Sign in')).toBeTruthy()
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/admin/oidc/status', expect.anything()))
    expect(screen.queryByRole('button', { name: 'Sign in with SSO' })).toBeNull()
  })

  it('offers the SSO button when the control plane reports OIDC configured', async () => {
    hoisted.getSession.mockRejectedValue(new ApiError(401, 'unauthenticated', 'no session'))
    stubOidc(true)
    renderShell()
    expect(await screen.findByRole('button', { name: 'Sign in with SSO' })).toBeTruthy()
  })

  it('shows the sign-in card when the control plane stops and fetch rejects', async () => {
    hoisted.getSession.mockRejectedValue(new TypeError('Failed to fetch'))
    renderShell()
    expect(await screen.findByText('Sign in')).toBeTruthy()
    expect(screen.queryByText('The session oracle did not answer')).toBeNull()
  })

  it.each([
    ['a 500', new ApiError(500, 'server_error', 'broken')],
    ['a 403', new ApiError(403, 'forbidden', 'no access')],
    ['an abort', Object.assign(new DOMException('Aborted', 'AbortError'), {})],
    ['a generic error', new Error('unexpected')],
  ])('keeps the error page for %s', async (_label, error) => {
    hoisted.getSession.mockRejectedValue(error)
    renderShell()
    expect(await screen.findByText('The session oracle did not answer')).toBeTruthy()
    expect(screen.queryByText('Sign in')).toBeNull()
  })

  it('renders the shell for a valid session', async () => {
    hoisted.getSession.mockResolvedValueOnce(session)
    renderShell()
    await waitFor(() => expect(screen.getByRole('navigation')).toBeTruthy())
  })

  it('passes the settings deployEnv to the top bar', async () => {
    hoisted.getSession.mockResolvedValueOnce(session)
    hoisted.getSettings.mockResolvedValueOnce({ deployEnv: 'dev' })
    renderShell()
    await waitFor(() => {
      const badge = document.querySelector<HTMLElement>('.topbar__deploy')
      expect(badge?.dataset.deployEnv).toBe('dev')
      expect(badge?.textContent?.trim()).toBe('Env: dev, Version: —, Bundle: —')
    })
  })
})
