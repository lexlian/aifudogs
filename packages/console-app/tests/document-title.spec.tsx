// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The browser tab follows the URL. A route change retitles the tab from the
 * screen manifest — one source of screen identity — rather than a second list
 * of ids and titles.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, render, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screenOf } from '../src/lib/manifest.ts'
import { AppShell } from '../src/components/shell/AppShell.tsx'

const hoisted = vi.hoisted(() => ({
  getSession: vi.fn(),
  pathname: '/console/overview',
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return { ...actual, getSession: hoisted.getSession, signOut: vi.fn(async () => undefined) }
})

vi.mock('../src/app/live.ts', () => ({
  useLiveChannel: () => ({ connected: false, lastEventAt: null }),
}))

vi.mock('../src/app/appearance.ts', () => ({
  THEMES: [],
  useAppearance: () => ({ theme: 'light', setTheme: () => undefined }),
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    useLocation: ({ select }: { readonly select?: (state: { pathname: string }) => string } = {}) =>
      select === undefined ? { pathname: hoisted.pathname } : select({ pathname: hoisted.pathname }),
    Outlet: () => null,
    Link: ({ children }: { readonly children?: unknown }) => children,
  }
})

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

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

describe('the browser tab title', () => {
  it('retitles from the manifest as the route changes', async () => {
    hoisted.getSession.mockResolvedValue(session)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const view = () => (
      <QueryClientProvider client={client}>
        <AppShell />
      </QueryClientProvider>
    )

    hoisted.pathname = '/console/keys'
    const { rerender } = render(view())
    await waitFor(() => expect(document.title).toBe(`${screenOf('keys').title} — aifudogs admin console`))

    hoisted.pathname = '/console/routing'
    rerender(view())
    await waitFor(() => expect(document.title).toBe(`${screenOf('routing').title} — aifudogs admin console`))
  })
})
