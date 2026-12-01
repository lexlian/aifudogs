// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

/** The Settings screen is display-only: it shows what the control plane resolved. */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SessionContext } from '../src/app/session-context.ts'
import { UiLocaleProvider, useUiLocale } from '../src/app/locale-context.tsx'
import { Rail } from '../src/components/shell/Rail.tsx'
import type { Session } from '../src/lib/api.ts'
import { configureLocale, currencySymbol, resetLocale } from '../src/lib/format.ts'
import { Settings } from '../src/screens/Settings.tsx'

const hoisted = vi.hoisted(() => ({ getSettings: vi.fn(), listOrgUnits: vi.fn() }))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return { ...actual, getSettings: hoisted.getSettings, listOrgUnits: hoisted.listOrgUnits }
})

// The rail is part of what the language switch retitles. Its links need no
// router here: only their text is under test.
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return { ...actual, Link: ({ children }: { readonly children?: unknown }) => children }
})

hoisted.listOrgUnits.mockResolvedValue([
  { id: 'org', kind: 'org', name: 'acme', path: 'acme' },
  { id: 'u_eng', kind: 'department', name: 'Engineering', path: 'acme/eng' },
  { id: 'u_ml', kind: 'team', name: 'MLOps', path: 'acme/eng/ml' },
])

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

function renderScreen(current: Session = session): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={current}>
        <Settings />
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** Settings plus the rail, inside the provider the language select controls. */
function renderConsole() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <UiLocaleProvider>
      <QueryClientProvider client={client}>
        <SessionContext.Provider value={session}>
          <Rail capabilities={session.capabilities} current="settings" />
          <Settings />
        </SessionContext.Provider>
      </QueryClientProvider>
    </UiLocaleProvider>,
  )
}

/** A definition list's values, looked up by their (possibly translated) term. */
function terms(region: HTMLElement): string[] {
  return [...region.querySelectorAll('dt')].map(node => node.textContent ?? '')
}

function valueFor(region: HTMLElement, term: string): string | undefined {
  const index = terms(region).indexOf(term)
  return index < 0 ? undefined : region.querySelectorAll('dd')[index]?.textContent ?? undefined
}

/** Wait for the settings query to paint the definition list, not its loading state. */
async function regionWithList(name: string): Promise<HTMLElement> {
  const region = await screen.findByRole('region', { name })
  await waitFor(() => expect(region.querySelector('dl')).not.toBeNull())
  return region
}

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
  resetLocale()
  window.localStorage.removeItem('afd.uiLocale')
  vi.clearAllMocks()
})

describe('the Settings localization region', () => {
  it('shows the resolved IANA zone with its UTC offset and the currency code with its symbol', async () => {
    hoisted.getSettings.mockResolvedValueOnce({
      host: '127.0.0.1',
      port: 9080,
      locale: { timezone: 'Asia/Shanghai', currency: 'CNY', currencySymbol: '¥' },
    })
    renderScreen()

    const region = await regionWithList('Localization')
    expect(valueFor(region, 'Timezone')).toBe('Asia/Shanghai (GMT+8)')
    expect(valueFor(region, 'Currency')).toBe('CNY (¥)')
    expect(within(region).getByText(/gateway\.config\.yaml/)).toBeTruthy()
    expect(terms(region)).toEqual(['UI language', 'Timezone', 'Currency'])
  })

  it('falls back to the bare zone name when the offset cannot be computed', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ locale: { timezone: 'Mars/Olympus' } })
    renderScreen()

    const region = await regionWithList('Localization')
    await waitFor(() => expect(valueFor(region, 'Timezone')).toBe('Mars/Olympus'))
  })

  it('falls back to a USD default label when the control plane sends no locale', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ locale: { currency: 'USD', currencySymbol: '$' } })
    renderScreen()

    const region = await regionWithList('Localization')
    expect(valueFor(region, 'Timezone')).toBe('—')
    expect(valueFor(region, 'Currency')).toBe('USD ($)')
  })

  it('agrees with the formatter on a code when CNY is known but its symbol has not loaded (D4)', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ locale: { currency: 'CNY' } })
    configureLocale({ currency: 'CNY' })
    renderScreen()

    const region = await regionWithList('Localization')
    expect(valueFor(region, 'Currency')).toBe('CNY (CNY)')
    expect(currencySymbol()).toBe('CNY')
  })

  it('names both values as absent until a locale is configured', async () => {
    hoisted.getSettings.mockResolvedValueOnce({})
    renderScreen()

    const region = await regionWithList('Localization')
    await waitFor(() => {
      expect(valueFor(region, 'Timezone')).toBe('—')
      expect(valueFor(region, 'Currency')).toBe('—')
    })
    // Both dashes are the shared named marker, not bare punctuation.
    expect(within(region).getAllByTitle('not reported')).toHaveLength(2)
  })

  it('keeps the Deployment, Session and JSON config regions intact', async () => {
    hoisted.getSettings.mockResolvedValueOnce({})
    renderScreen()

    expect(await screen.findByRole('region', { name: 'Deployment' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'Session' })).toBeTruthy()
    expect(screen.getByRole('region', { name: 'JSON config' })).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Redacted configuration' })).toBeNull()
  })
})

describe('the Settings deployment panel', () => {
  // The control plane sends host/port at the top level, the org and database
  // under controlPlane, and the deployment version at the top level. Reading a
  // nested `control` object made these readouts show permanent dashes while the
  // raw JSON below them had the values.
  it('reads the deployment fields from the flat settings response the API sends', async () => {
    hoisted.getSettings.mockResolvedValueOnce({
      deployEnv: 'test',
      version: '2.1.0',
      host: '127.0.0.1',
      port: 8080,
      dataDir: './data',
      controlPlane: { org: 'default', database: './data/control.sqlite' },
    })
    renderScreen()

    const region = await regionWithList('Deployment')
    await waitFor(() => {
      expect(terms(region)).toEqual([
        'Deploy environment', 'Strict version mode', 'Version', 'Host', 'Port', 'Organization', 'Control database', 'Data directory', 'Tokenizer',
      ])
      expect([...region.querySelectorAll('dd')].map(node => node.textContent)).toEqual([
        'test', '—', '2.1.0', '127.0.0.1', '8080', 'default', './data/control.sqlite', './data', 'heuristic (built-in)',
      ])
    })
    expect(within(region).queryByText('Models')).toBeNull()
  })

  it('names the tokenizer mode and the encoder that serves it', async () => {
    hoisted.getSettings.mockResolvedValueOnce({ tokenizer: { mode: 'local', local: { encoding: 'cl100k_base' } } })
    renderScreen()
    const region = await regionWithList('Deployment')
    await waitFor(() => expect(valueFor(region, 'Tokenizer')).toBe('local (cl100k_base)'))

    hoisted.getSettings.mockResolvedValueOnce({ tokenizer: { mode: 'provider', provider: { model: 'claude-count' } } })
    cleanup()
    renderScreen()
    const second = await regionWithList('Deployment')
    await waitFor(() => expect(valueFor(second, 'Tokenizer')).toBe('provider (claude-count)'))
  })

  it('shows a dash for an absent version or control database', async () => {
    hoisted.getSettings.mockResolvedValueOnce({})
    renderScreen()

    const region = await regionWithList('Deployment')
    await waitFor(() => {
      expect(valueFor(region, 'Version')).toBe('—')
      expect(valueFor(region, 'Control database')).toBe('—')
    })
  })

  it('shows the effective scope as a root-inclusive name-only path, not an id chain', async () => {
    hoisted.getSettings.mockResolvedValueOnce({})
    renderScreen({
      ...session,
      scope: { orgId: 'acme', departmentId: 'u_eng', teamId: 'u_ml' },
    })

    const region = await regionWithList('Session')
    await waitFor(() => expect(valueFor(region, 'Effective scope')).toBe('acme/eng/ml'))
  })

})

describe('the Settings JSON config panel', () => {
  it('renders the whole redacted payload as pretty JSON without a more/less control', async () => {
    const payload = {
      host: '127.0.0.1', port: 9080, dataDir: './data', extra1: 'a', extra2: 'b',
      extra3: 'c', extra4: 'd', extra5: 'e', extra6: 'f', extra7: 'g', extra8: 'h',
      extra9: 'i',
    }
    hoisted.getSettings.mockResolvedValueOnce(payload)
    renderScreen()

    const region = await screen.findByRole('region', { name: 'JSON config' })
    await waitFor(() => expect(region.querySelector('.code-block')).not.toBeNull())
    const snippet = region.querySelector<HTMLElement>('.code-block')!
    expect(snippet.textContent).toBe(JSON.stringify(payload, null, 2))
    // The bounded box is a primitive modifier plus its ceiling, not bespoke CSS.
    expect(snippet.classList.contains('code-block--scroll')).toBe(true)
    expect(snippet.style.maxHeight).toBe('420px')
    expect(within(region).getByRole('button', { name: 'Copy' })).toBeDefined()
  })

  it('copies the entire pretty-printed configuration to the clipboard', async () => {
    const payload = { host: '127.0.0.1', port: 9080, nested: { version: 'local-1' } }
    hoisted.getSettings.mockResolvedValueOnce(payload)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    renderScreen()

    const region = await screen.findByRole('region', { name: 'JSON config' })
    const copy = within(region).getByRole('button', { name: 'Copy' }) as HTMLButtonElement
    await waitFor(() => expect(copy.disabled).toBe(false))
    fireEvent.click(copy)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(JSON.stringify(payload, null, 2)))
  })
})

function UntranslatedProbe(): ReactNode {
  const { t } = useUiLocale()
  return <span>{t('A string with no translation')}</span>
}

describe('the console UI language', () => {
  it('switches Settings and rail labels immediately and persists across a remount', async () => {
    hoisted.getSettings.mockResolvedValue({
      host: '127.0.0.1',
      locale: { timezone: 'Asia/Shanghai' },
    })
    const view = renderConsole()

    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy()
    const rail = screen.getByRole('navigation', { name: 'Console sections' })
    expect(within(rail).getByText('Overview')).toBeTruthy()
    const region = await regionWithList('Localization')
    const select = within(region).getByRole('combobox', { name: 'UI language' })

    fireEvent.change(select, { target: { value: 'zh' } })

    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeTruthy()
    expect(screen.getByRole('region', { name: '本地化' })).toBeTruthy()
    expect(within(screen.getByRole('navigation', { name: '控制台栏目' })).getByText('概览')).toBeTruthy()
    const zhRegion = screen.getByRole('region', { name: '本地化' })
    expect(terms(zhRegion)).toEqual(['界面语言', '时区', '货币'])
    expect(valueFor(zhRegion, '时区')).toBe('Asia/Shanghai (GMT+8)')
    expect(window.localStorage.getItem('afd.uiLocale')).toBe('zh')

    view.unmount()
    renderConsole()
    expect(screen.getByRole('heading', { level: 1, name: '设置' })).toBeTruthy()
    const persisted = await regionWithList('本地化')
    expect(within(persisted).getByRole('combobox', { name: '界面语言' })).toBeTruthy()
  })

  it('keeps an untranslated string in English instead of showing a raw key', () => {
    window.localStorage.setItem('afd.uiLocale', 'zh')
    render(
      <UiLocaleProvider>
        <UntranslatedProbe />
      </UiLocaleProvider>,
    )
    expect(screen.getByText('A string with no translation')).toBeTruthy()
  })
})
