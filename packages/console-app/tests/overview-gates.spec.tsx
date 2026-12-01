// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { SessionContext } from '../src/app/session-context.ts'
import { ToastProvider } from '../src/components/ui/Toast.tsx'
import { Overview } from '../src/screens/Overview.tsx'
import { ApiError } from '../src/lib/api.ts'
import type { CatalogSnapshot, DataPlaneTelemetry, GateLineConfig, PhaseTelemetry, PluginInventoryEntry, Session } from '../src/lib/api.ts'

/** The settings the control plane forwards; the SPA owns no gate numbers. */
const GATE_SETTINGS: GateLineConfig = {
  windowSeconds: 300,
  basis: 'fault',
  thresholds: { healthyMax: 0.1, watchMax: 1 },
  minSamples: 2,
}

/** The catalog fixture always carries a plugin inventory and telemetry. */
type LoadedCatalog = CatalogSnapshot & {
  readonly plugins: readonly PluginInventoryEntry[]
  readonly telemetry: DataPlaneTelemetry
}

/**
 * The Overview's request-path gate line.
 *
 * A refusal belongs to the gate that refused it, and a gate that has refused
 * nothing — or has not been observed at all — is drawn as its named state,
 * never as a fabricated zero. The admission (`auth`) refusal is the case that
 * used to read 0 while `/metrics` had no series.
 */

const hoisted = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getPolicyBundle: vi.fn(),
  getBudgetVersion: vi.fn(),
  getCatalog: vi.fn(),
  getLiveTelemetry: vi.fn(),
  getUsage: vi.fn(),
  queryAudit: vi.fn(),
  listKeys: vi.fn(),
  listOrgUnits: vi.fn(),
  listVirtualModels: vi.fn(),
  getBudgets: vi.fn(),
  getBudgetConsumption: vi.fn(),
}))

hoisted.getSettings.mockImplementation(async () => ({ console: { gates: GATE_SETTINGS } }))
hoisted.getPolicyBundle.mockImplementation(async () => ({
  version: 3,
  generation: 'gen-0123456789ab',
  compiledAt: '2026-11-15T08:00:00.000Z',
}))
hoisted.getBudgetVersion.mockImplementation(async () => ({ generation: 4 }))
hoisted.getUsage.mockImplementation(async () => ({ count: 0 }))
hoisted.queryAudit.mockImplementation(async () => ({ count: 0, entries: [] }))
hoisted.listKeys.mockImplementation(async () => [
  { id: 'k1', name: 'one', environment: 'prod', principalId: 'svc:a', principalType: 'service_account', orgId: 'acme', disabled: false },
  { id: 'k2', name: 'two', environment: 'prod', principalId: 'svc:b', principalType: 'service_account', orgId: 'acme', disabled: true },
])
hoisted.listOrgUnits.mockImplementation(async () => [
  { id: 'acme', kind: 'org', name: 'Acme', path: 'acme' },
  { id: 'd-eng', kind: 'department', name: 'Engineering', path: 'acme/eng' },
])
hoisted.listVirtualModels.mockImplementation(async () => ({ virtualModels: [{ id: 'vm1' }] }))
hoisted.getBudgets.mockImplementation(async () => ({
  version: 1,
  tags: [{ orgId: 'acme', id: 'bt-prod', name: 'Production', createdAt: '2026-11-01T00:00:00Z' }],
  rateLimits: [], exceptions: [], units: [],
  limits: [{ id: 'l1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', hardMicros: 100, warnMicros: 80, anchorAt: '2026-11-18T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' }],
}))
hoisted.getBudgetConsumption.mockImplementation(async () => ({
  computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
  entries: [{ targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', windowStart: '2026-11-18', spentMicros: 81, requests: 10 }],
}))
// Before the first 5 s publish the live slot is empty; the Overview then
// falls back to the catalog copy, which is what every gate fixture below uses.
hoisted.getLiveTelemetry.mockImplementation(async () => ({ telemetry: null as unknown as DataPlaneTelemetry }))
hoisted.getCatalog.mockImplementation(async () => ({
  generatedAt: '2026-11-15T09:00:00.000Z',
  models: [],
  rateCard: null,
  plugins: [
    { name: 'guardrail.layer-1', priority: 0, phases: [{ phase: 'request', policy: 'fail-closed' }], streamInspector: true },
    { name: 'cache.lookup', priority: 0, phases: [{ phase: 'cacheLookup', policy: 'fail-open' }], streamInspector: false },
    { name: 'identity.local', priority: 0, phases: [{ phase: 'auth', policy: 'fail-closed' }], streamInspector: false },
    { name: 'policy.bundle', priority: 0, phases: [{ phase: 'authorize', policy: 'fail-closed' }], streamInspector: false },
    { name: 'budget.limits', priority: 0, phases: [{ phase: 'budget', policy: 'fail-closed' }], streamInspector: false },
  ],
  guardrails: null,
  telemetry: {
    reportedAt: '2026-11-15T09:00:00.000Z',
    startedAt: '2026-11-15T08:00:00.000Z',
    windowSeconds: 300,
    phases: {
      // One sample, below the default guard of 2: the classification step is
      // still green because it has no gate verdict to withhold.
      request: { entered: 1, refused: 0, faults: 0, window: { entered: 1, refused: 0, faults: 0 } },
      // 2 % denied is policy working: the pass rate is 98 %, the fault rate is
      // zero, so the verdict is green.
      authorize: { entered: 100, refused: 2, faults: 0, window: { entered: 100, refused: 2, faults: 0 } },
      // One sample is below the default guard of 2.
      budget: { entered: 1, refused: 0, faults: 0, window: { entered: 1, refused: 0, faults: 0 } },
    },
    providers: {},
    latency: { p50Ms: null, samples: 0 },
    plugins: { failures: 0 },
    fleet: { instances: 1, inFlight: 0 },
    cache: { hits: 40, misses: 60, hitRatio: 0.4 },
    // No handler and no catalog `compression` block in this snapshot, so the
    // compress gate reads `not configured`, not a savings ratio.
    compression: {
      requests: 0,
      applied: 0,
      skipped: 0,
      degraded: 0,
      tokensBefore: 0,
      tokensAfter: 0,
      savedRatio: null,
    },
    // A real bucket series: the headline cards draw it as a trend line.
    trend: {
      '1m': [
        { at: '2026-11-15T08:59:00.000Z', admitted: 2, refused: 0 },
        { at: '2026-11-15T09:00:00.000Z', admitted: 3, refused: 1 },
      ],
      '5m': [
        { at: '2026-11-15T08:56:00.000Z', admitted: 1, refused: 0 },
        { at: '2026-11-15T08:57:00.000Z', admitted: 5, refused: 2 },
        { at: '2026-11-15T08:58:00.000Z', admitted: 4, refused: 0 },
        { at: '2026-11-15T08:59:00.000Z', admitted: 2, refused: 0 },
        { at: '2026-11-15T09:00:00.000Z', admitted: 3, refused: 1 },
      ],
    },
  },
}))

vi.mock('../src/lib/api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api.ts')>()
  return {
    ...actual,
    getSettings: hoisted.getSettings,
    getPolicyBundle: hoisted.getPolicyBundle,
    getBudgetVersion: hoisted.getBudgetVersion,
    getCatalog: hoisted.getCatalog,
    getLiveTelemetry: hoisted.getLiveTelemetry,
    getUsage: hoisted.getUsage,
    queryAudit: hoisted.queryAudit,
    listKeys: hoisted.listKeys,
    listOrgUnits: hoisted.listOrgUnits,
    listVirtualModels: hoisted.listVirtualModels,
    getBudgets: hoisted.getBudgets,
    getBudgetConsumption: hoisted.getBudgetConsumption,
  }
})

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return {
    ...actual,
    // Render a real href so the deep links can be asserted. The console route
    // is `/console/$screen` with the search object as its query string.
    Link: ({ children, className, params, search, ...rest }: {
      readonly children?: ReactNode
      readonly className?: string
      readonly params?: { readonly screen?: string }
      readonly search?: Readonly<Record<string, string>>
      readonly 'aria-label'?: string
      readonly title?: string
    }) => {
      const query = search === undefined ? '' : `?${new URLSearchParams(search as Record<string, string>).toString()}`
      return <a className={className} href={`/console/${params?.screen ?? ''}${query}`} {...rest}>{children}</a>
    },
  }
})

beforeAll(() => {
  // jsdom has no native <dialog>; the primitive relies on showModal/close.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void { this.setAttribute('open', '') }
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void { this.removeAttribute('open') }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

const session: Session = {
  subject: { principalId: 'user:me', principalType: 'user', scope: { orgId: 'acme' }, roles: ['admin'] },
  scope: { orgId: 'acme' },
  roles: ['admin'],
  capabilities: ['*'],
}

/** Render the screen inside the providers the shell supplies. */
function renderScreen(): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <SessionContext.Provider value={session}>
        <ToastProvider>
          <Overview />
        </ToastProvider>
      </SessionContext.Provider>
    </QueryClientProvider>,
  )
}

/** The parts line of one statement card, keyed by its leading label. */
function cardParts(prefix: string): string | undefined {
  const card = [...document.querySelectorAll('.readout')]
    .find(node => node.querySelector('.readout__label')?.textContent?.startsWith(prefix) === true)
  return card?.querySelector('.readout__delta')?.textContent ?? undefined
}

describe('the Overview gate line', () => {
  it('reads request-path metrics from the live snapshot when it is available', async () => {
    const catalog = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getLiveTelemetry.mockResolvedValueOnce({
      telemetry: {
        ...catalog.telemetry,
        reportedAt: '2026-11-21T10:00:05.000Z',
        phases: {
          ...catalog.telemetry.phases,
          authorize: {
            entered: 10, refused: 5, faults: 0,
            window: { entered: 10, refused: 5, faults: 0 },
          },
        },
      },
    })
    renderScreen()

    const authorize = await screen.findByTitle('authorize — fault rate in band')
    // The catalog copy says 98 % for the same gate; the 5 s snapshot says 50 %.
    expect(within(authorize).getByText('50%')).toBeTruthy()
  })

  it('names the gate line as not configured until the settings carry numbers', async () => {
    hoisted.getSettings.mockResolvedValueOnce({})
    renderScreen()

    expect(await screen.findByText('Gate settings are not configured')).toBeTruthy()
    expect(document.querySelector('.gateline')).toBeNull()
    expect(screen.queryByTitle('authorize — fault rate in band')).toBeNull()
  })

  it('shows the pass rate, the totals, and a verdict per gate', async () => {
    renderScreen()

    const authorize = await screen.findByTitle('authorize — fault rate in band')
    expect(within(authorize).getByText('98%')).toBeTruthy()
    // One tally row: processed plus one merged red bubble, never two reds.
    expect(within(authorize).getByRole('img', { name: '98 processed' })).toBeTruthy()
    expect(within(authorize).getByRole('img', { name: '2 blocked and 0 errors' })).toBeTruthy()
    expect(within(authorize).queryByRole('img', { name: '0 errors' })).toBeNull()
    expect(authorize.className).toContain('gate--healthy')

    // One sample cannot be judged; the rate is still shown, greyed.
    const budget = screen.getByTitle('budget — too few requests to judge (n=1)')
    expect(within(budget).getByText('100%')).toBeTruthy()
    expect(budget.className).toContain('gate--insufficient')

    // A gate with a handler but no series is named, never drawn as zero.
    const auth = screen.getByTitle('auth — not reported')
    // Both absent figures use the one named marker, never a bare dash.
    const dashes = within(auth).getAllByText('—')
    expect(dashes).toHaveLength(2)
    expect(dashes.every(node => node.getAttribute('aria-label') === 'not reported')).toBe(true)
    expect(within(auth).queryByText(/refused$/)).toBeNull()

    // No compressor handler and no catalog status: the node is not drawn, and
    // the footer names it instead of claiming a gate that does not exist.
    expect(screen.queryByTitle(/compress — not configured/)).toBeNull()
    expect(screen.getByText(/Not wired and hidden:.*compress/)).toBeTruthy()

    // `request` classifies; it has no refusal decision and is always green.
    const request = screen.getByTitle('request — classification step')
    expect(within(request).getByText('100%')).toBeTruthy()
    expect(within(request).getByRole('img', { name: '1 processed' })).toBeTruthy()
    expect(request.className).toContain('gate--healthy')

    // The provider cache is a value KPI, not a pass rate. Its one row names the
    // layer; no L1 row appears until the data plane reports one.
    const cache = screen.getByTitle('cacheLookup — hit rate')
    expect(within(cache).getByText('40%')).toBeTruthy()
    expect(within(cache).getByRole('img', { name: '100 cache lookups processed' })).toBeTruthy()
    expect(within(cache).getByRole('img', { name: '40 L0 cache hits' })).toBeTruthy()
    expect(within(cache).queryByRole('img', { name: /L1/ })).toBeNull()

    // Admission runs before the scope, so `auth` is the first node on screen
    // and `request` sits between it and `authorize`.
    const order = [...document.querySelectorAll('.gate__name')].map(node => node.textContent)
    expect(order.slice(0, 3)).toEqual(['auth', 'request', 'authorize'])
  })

  it('bands only the dispatch phases that are wired, without changing a node', async () => {
    renderScreen()

    // Before the catalog arrives only compress is known-unwired; wait for the
    // full inventory so the other absent phases are filtered too.
    await screen.findByText(/Not wired and hidden:.*upstream/)
    const names = [...document.querySelectorAll('.gate__name')].map(node => node.textContent)
    expect(names).toHaveLength(6)
    expect(names).not.toContain('upstream')
    await screen.findByTitle('auth — not reported')

    const band = await screen.findByRole('group', { name: 'dispatch: streamChunk' })
    expect(within(band).getAllByText(/^(route|upstream|streamChunk)$/).map(node => node.textContent)).toEqual(['streamChunk'])
    // The caption is on screen, not hidden in a `title`.
    expect(within(band).getByText('dispatch')).toBeTruthy()
    // streamChunk counts as wired through the inspector even without a
    // scoped phase handler; it keeps its honest "not reported" state.
    await within(band).findByTitle('streamChunk — not reported')
    expect(document.querySelectorAll('[title$="— not present"]')).toHaveLength(0)
    expect(screen.getByText(/Not wired and hidden:.*upstream/)).toBeTruthy()
  })

  it('draws a solid L1-only cache KPI, not a hollow unreported node', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      telemetry: {
        ...base.telemetry,
        // The provider cache was idle but the gateway cache ran: the node must
        // use L1's own ratio and paint a value verdict.
        cache: { hits: 0, misses: 0, hitRatio: null, l1: { hits: 3, misses: 1, hitRatio: 0.75 } },
      },
    })
    renderScreen()
    const cache = await screen.findByTitle('cacheLookup — hit rate')
    expect(within(cache).getByText('75%')).toBeTruthy()
    expect(cache.className).toContain('gate--value')
    expect(cache.querySelector('.gate__icon--value')).toBeTruthy()
    expect(cache.querySelector('.gate__rate--muted')).toBeNull()
    expect(within(cache).getByRole('img', { name: '4 cache lookups processed' })).toBeTruthy()
    expect(within(cache).getByRole('img', { name: '3 L1 cache hits' })).toBeTruthy()
    // The companion Cache panel names the real L1 ratio, not "not reported".
    expect(screen.queryByText('No cache observations')).toBeNull()
    expect(screen.getByText('75.0%')).toBeTruthy()
  })

  it('counts one lookup per request in the Cache card when both layers report', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      telemetry: {
        ...base.telemetry,
        cache: { hits: 8, misses: 42, hitRatio: 0.16, l1: { hits: 0, misses: 50, hitRatio: 0 } },
      },
    })
    renderScreen()
    const card = await screen.findByRole('region', { name: 'Cache' })
    await waitFor(() => expect([...card.querySelectorAll('dt')].some(dt => dt.textContent === 'Total lookups')).toBe(true))
    const total = [...card.querySelectorAll('dt')].find(dt => dt.textContent === 'Total lookups')?.nextElementSibling?.textContent
    expect(total).toBe('50')
    // The pipeline node and the card must read the same request count.
    const node = await screen.findByTitle('cacheLookup — hit rate')
    expect(within(node).getByRole('img', { name: '50 cache lookups processed' })).toBeTruthy()
  })

  it('shows dashes instead of zero bubbles when generic phases have no metrics', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const zero = { entered: 0, refused: 0, faults: 0, window: { entered: 0, refused: 0, faults: 0 } }
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      telemetry: {
        ...base.telemetry,
        phases: { auth: zero, request: zero, authorize: zero, budget: zero },
        windows: { '1m': {}, '5m': {}, '1h': {}, '1d': {}, '1w': {} },
        cache: { hits: 0, misses: 0, hitRatio: null },
      },
    })
    renderScreen()
    for (const phase of ['auth', 'request', 'authorize', 'budget']) {
      const node = await screen.findByTitle(new RegExp(`^${phase} — not reported`))
      expect(node.querySelector('.bubble')).toBeNull()
      expect(within(node).getAllByText('—')).toHaveLength(2)
    }
  })

  it('draws solid nodes from a period window without lifetime phases', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const counts = (refused: number) => ({ entered: 50, refused, faults: 0 })
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      telemetry: {
        ...base.telemetry,
        phases: {},
        windows: {
          '1m': {},
          '5m': {
            auth: counts(1), request: counts(0),
            authorize: counts(1), budget: counts(0),
          },
          '1h': {}, '1d': {}, '1w': {},
        },
      },
    })
    renderScreen()
    for (const phase of ['auth', 'request', 'authorize', 'budget']) {
      const node = await screen.findByTitle(new RegExp(`^${phase} — `))
      expect(node.className).not.toContain('gate--unreported')
      expect(node.querySelector('.gate__icon--unreported')).toBeNull()
      expect(within(node).getByText(/%$/)).toBeTruthy()
    }
  })

  it('shows every node hollow in a period with no window data', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const win = { entered: 50, refused: 1, faults: 0 }
    const lifetime = { ...win, window: win }
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      compression: { enabled: true, stage: 'extractive' },
      telemetry: {
        ...base.telemetry,
        phases: { auth: lifetime, request: lifetime, authorize: lifetime, budget: lifetime },
        windows: {
          '1m': {},
          '5m': { auth: win, request: win, authorize: win, budget: win },
          '1h': {}, '1d': {}, '1w': {},
        },
        windowsCache: {
          '1m': { hits: null, misses: null, hitRatio: null },
          '5m': base.telemetry.cache,
        },
        windowsCompression: {
          '1m': { requests: 0, applied: 0, skipped: 0, degraded: 0, tokensBefore: 0, tokensAfter: 0, savedRatio: null },
          '5m': base.telemetry.compression!,
        },
      },
    })
    renderScreen()
    await screen.findByTitle('authorize — fault rate in band')
    fireEvent.click(screen.getByRole('button', { name: '1 min' }))
    await waitFor(() => expect(screen.getByTitle('auth — not reported')).toBeTruthy())
    for (const phase of ['auth', 'request', 'authorize', 'budget', 'compress', 'cacheLookup']) {
      const node = await screen.findByTitle(new RegExp(`^${phase} — `))
      expect(['gate--unreported', 'gate--disabled'].some(name => node.className.includes(name))).toBe(true)
      expect(node.querySelector('.bubble')).toBeNull()
      expect(within(node).getAllByText('—')).toHaveLength(2)
    }
  })

  it('keeps a phase proved by its counters even without an inventory handler', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      plugins: base.plugins.filter(plugin => plugin.name !== 'cache.lookup'),
    })
    renderScreen()
    // No cache.lookup plugin in the inventory, but the snapshot reports hits:
    // provision is proved, so the KPI is still drawn.
    expect(await screen.findByTitle('cacheLookup — hit rate')).toBeTruthy()
  })

  it('hides a phase that has neither a producer nor counters', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      plugins: base.plugins.map(plugin => ({ ...plugin, streamInspector: false })),
    })
    renderScreen()
    await screen.findByText(/Not wired and hidden:.*streamChunk/)
    // The hidden phase has no node, but reported-but-unobserved phases remain.
    expect(document.querySelector('.gateline')?.textContent).not.toContain('streamChunk')
    expect(screen.getByTitle('auth — not reported')).toBeTruthy()
  })

  it('shows a muted dash instead of a green zero bubble when the KPIs have no metrics', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      compression: { enabled: true, stage: 'extractive' },
      plugins: [
        ...base.plugins,
        { name: 'compression.extractive', priority: 0, phases: [{ phase: 'compress', policy: 'fail-closed' }], streamInspector: false },
      ],
      telemetry: {
        ...base.telemetry,
        phases: {},
        cache: { hits: 0, misses: 0, hitRatio: null },
        compression: {
          requests: 0, applied: 0, skipped: 0, degraded: 0,
          tokensBefore: 0, tokensAfter: 0, savedRatio: null,
        },
      },
    })
    renderScreen()

    await waitFor(() => expect(document.querySelector('.gate')).not.toBeNull())
    for (const phase of ['compress', 'cacheLookup']) {
      const node = await screen.findByTitle(new RegExp(`^${phase} — not reported`))
      expect(node.className).toContain('gate--unreported')
      // No green "0 compressed" / "L0: 0" label for an unobserved KPI.
      expect(node.querySelector('.bubble')).toBeNull()
      expect(within(node).getAllByText('—')).toHaveLength(2)
    }
  })

  it('paints the compression savings KPI when the catalog reports an active compressor', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      compression: { enabled: true, stage: 'extractive' },
      plugins: [
        ...base.plugins,
        { name: 'compression.extractive', priority: 0, phases: [{ phase: 'compress', policy: 'fail-closed' }], streamInspector: false },
      ],
      telemetry: {
        ...base.telemetry,
        compression: {
          requests: 100,
          applied: 90,
          skipped: 8,
          degraded: 2,
          tokensBefore: 10_000,
          tokensAfter: 7_000,
          savedRatio: 0.3,
        },
      },
    })
    renderScreen()

    const compress = await screen.findByTitle(/compress — tokens saved/)
    expect(within(compress).getByText('30%')).toBeTruthy()
    // Applied / skipped / degraded share one line; no total bubble here.
    expect(within(compress).getByRole('img', { name: '90 compressed' })).toBeTruthy()
    expect(within(compress).getByRole('img', { name: '8 skipped compression' })).toBeTruthy()
    expect(within(compress).getByRole('img', { name: '2 degraded compression' })).toBeTruthy()
    expect(within(compress).queryByRole('img', { name: /total requests/ })).toBeNull()
    expect(compress.getAttribute('title')).toContain('10,000 → 7,000 tok')
    expect(compress.className).toContain('gate--value')

    // The KPI does not move the other nodes: compress precedes cacheLookup.
    const names = [...document.querySelectorAll('.gate__name')].map(node => node.textContent)
    expect(names[names.indexOf('compress') + 1]).toBe('cacheLookup')
    expect(names).toContain('compress')
  })

  it('draws two centred rows, with totals only on auth, complete and audit', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const phase = (entered: number, refused = 0) => ({
      entered, refused, faults: 0,
      window: { entered, refused, faults: 0 },
    })
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      plugins: [
        ...base.plugins,
        { name: 'route.registry', priority: 0, phases: [{ phase: 'route', policy: 'fail-closed' }], streamInspector: false },
        { name: 'cache.response', priority: 0, phases: [{ phase: 'complete', policy: 'fail-open' }], streamInspector: false },
        { name: 'audit.chain', priority: 0, phases: [{ phase: 'audit', policy: 'fail-open' }], streamInspector: false },
      ],
      telemetry: {
        ...base.telemetry,
        phases: {
          ...base.telemetry.phases,
          auth: phase(200, 4),
          complete: phase(196),
          audit: phase(196),
        },
        cache: { ...base.telemetry.cache, l1: { hits: 25, misses: 75 } },
      },
    })
    renderScreen()
    // The rows exist on first paint; wait for the mocked catalog's telemetry
    // before asserting the tallies it carries.
    await screen.findByTitle('auth — fault rate in band')

    const tracks = document.querySelectorAll('.gateline__track')
    expect(tracks).toHaveLength(2)
    const firstNames = [...tracks[0]!.querySelectorAll('.gate__name')].map(node => node.textContent)
    expect(firstNames.at(-1)).toBe('cacheLookup')
    expect(tracks[1]!.querySelector('[role="group"]')?.getAttribute('aria-label'))
      .toBe('dispatch: route, streamChunk')

    // Only the three nodes at the ends of the request carry a denominator.
    const totals = [...document.querySelectorAll('.bubble--total')].map(node => node.getAttribute('aria-label'))
    expect(totals).toEqual(['200 total requests', '196 total requests', '196 total requests'])

    // The L1 row appears only when the snapshot carries an L1 count.
    const cache = await screen.findByTitle('cacheLookup — hit rate')
    expect(within(cache).getByRole('img', { name: '25 L1 cache hits' })).toBeTruthy()
    expect(within(cache).getByText('L1:')).toBeTruthy()
  })

  it('names a present-but-disabled config block instead of painting savings', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      compression: { enabled: false, stage: 'off' },
      telemetry: {
        ...base.telemetry,
        compression: {
          requests: 100,
          applied: 90,
          skipped: 8,
          degraded: 2,
          tokensBefore: 10_000,
          tokensAfter: 7_000,
          savedRatio: 0.3,
        },
      },
    })
    renderScreen()

    const compress = await screen.findByTitle('compress — disabled by config')
    expect(within(compress).getAllByText('—')).toHaveLength(2)
    expect(compress.className).toContain('gate--disabled')
  })

  it('opens the explanation drawer from a focused gate node with Enter or Space', async () => {
    renderScreen()

    const auth = await screen.findByTitle('auth — not reported')
    expect(auth.getAttribute('role')).toBe('button')
    expect(auth.getAttribute('aria-label')).toBe('Explain auth — not reported')
    auth.focus()
    fireEvent.keyDown(auth, { key: 'Enter' })

    const drawer = await screen.findByRole('dialog', { name: 'Explain auth' })
    expect(within(drawer).getByText('Credentials are checked at admission, before a request scope exists.')).toBeTruthy()
    fireEvent.click(within(drawer).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    const authorize = screen.getByTitle('authorize — fault rate in band')
    fireEvent.keyDown(authorize, { key: ' ' })
    expect(await screen.findByRole('dialog', { name: 'Explain authorize' })).toBeTruthy()
  })

  it('lists refusal reason codes only when the snapshot reports them', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const authorize = base.telemetry.phases.authorize as PhaseTelemetry
    hoisted.getCatalog.mockResolvedValueOnce({
      ...base,
      telemetry: {
        ...base.telemetry,
        phases: {
          ...base.telemetry.phases,
          authorize: { ...authorize, byReason: { 'pii.email': 1, 'abac.denied': 1 } },
        },
      },
    })
    renderScreen()

    fireEvent.click(await screen.findByTitle('authorize — fault rate in band'))
    const drawer = await screen.findByRole('dialog', { name: 'Explain authorize' })
    expect(within(drawer).getByText('Refusal reasons')).toBeTruthy()
    expect(within(drawer).getByText('pii.email').nextElementSibling?.textContent).toBe('1')
    expect(within(drawer).getByText('abac.denied').nextElementSibling?.textContent).toBe('1')
  })

  it('leaves the refusal reason list out when the snapshot reports none', async () => {
    renderScreen()

    fireEvent.click(await screen.findByTitle('authorize — fault rate in band'))
    const drawer = await screen.findByRole('dialog', { name: 'Explain authorize' })
    expect(within(drawer).queryByText('Refusal reasons')).toBeNull()
  })

  it('offers real next hops with their filters, and a note where none exists', async () => {
    renderScreen()

    fireEvent.click(await screen.findByTitle('streamChunk — not reported'))
    const guardDrawer = await screen.findByRole('dialog', { name: 'Explain streamChunk' })
    expect(within(guardDrawer).getByRole('link', { name: 'Review streamChunk decisions' }).getAttribute('href'))
      .toBe('/console/egress?surface=streamChunk')
    expect(within(guardDrawer).getByRole('link', { name: 'Open Plugins' }).getAttribute('href')).toBe('/console/plugins')

    fireEvent.click(within(guardDrawer).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByTitle('authorize — fault rate in band'))
    const other = await screen.findByRole('dialog', { name: 'Explain authorize' })
    expect(within(other).queryByRole('link', { name: /Review .* decisions/ })).toBeNull()
    expect(within(other).getByText('No decision view is pre-filtered for this phase.')).toBeTruthy()
  })

  it('draws the eight cards as statements with a total and its parts', async () => {
    renderScreen()
    // The counting queries resolve after the first paint; wait for one cell.
    expect(await screen.findByText('1 active of 2 issued')).toBeTruthy()
    await waitFor(() => {
      const labels = [...document.querySelectorAll('.readout__label')].map(node => node.textContent)
      expect(labels).toEqual([
        'All models: 1', 'Organization: 2', 'API Keys: 1', 'Budgets: 1',
        'Admitted: —', 'Refused: 2', 'Spend total: USD0.00', 'Org limit: N/A',
      ])
    })
    expect(cardParts('All models')).toBe('Models: 0, Virtuals: 1')
    expect(cardParts('Organization')).toBe('units in the org tree')
    expect(cardParts('Budgets')).toBe('Org level: 0, Budget tags: 1')
    // The money readout names its window, source and request count.
    expect(screen.getByText('daily window · live · 10 requests')).toBeTruthy()
    expect(screen.getByText(/Production · .*81\.0% of daily limit/)).toBeTruthy()
  })

  it('draws real trend lines on Admitted and Refused without trailing since/none-refused text', async () => {
    renderScreen()
    await waitFor(() => {
      const admitted = [...document.querySelectorAll('.readout')]
        .find(node => node.querySelector('.readout__label')?.textContent?.startsWith('Admitted:') === true)
      expect(admitted?.querySelector('svg.readout__spark polyline')).toBeTruthy()
    })
    const card = (label: string): Element => [...document.querySelectorAll('.readout')]
      .find(node => node.querySelector('.readout__label')?.textContent?.startsWith(`${label}:`) === true)!
    // Five points for the default 5m period; the two cards use different series.
    const admittedPoints = card('Admitted').querySelector('polyline')?.getAttribute('points') ?? ''
    const refusedPoints = card('Refused').querySelector('polyline')?.getAttribute('points') ?? ''
    expect(admittedPoints.split(' ')).toHaveLength(5)
    expect(refusedPoints.split(' ')).toHaveLength(5)
    expect(admittedPoints).not.toBe(refusedPoints)
    expect(card('Admitted').querySelector('.readout__delta')?.textContent).toBe('last 5 min')
    expect(card('Refused').querySelector('.readout__delta')?.textContent).toBe('last 5 min')
    expect(document.body.textContent).not.toMatch(/· since \d{4}-/)
    expect(document.body.textContent).not.toContain('none refused')
  })

  it('hides the trend line when the snapshot predates bucketing', async () => {
    const base = await hoisted.getCatalog() as LoadedCatalog
    const { trend: _trend, ...withoutTrend } = base.telemetry
    hoisted.getCatalog.mockResolvedValueOnce({ ...base, telemetry: withoutTrend })
    renderScreen()
    await screen.findByText('1 active of 2 issued')
    const admitted = [...document.querySelectorAll('.readout')]
      .find(node => node.querySelector('.readout__label')?.textContent?.startsWith('Admitted:') === true)!
    expect(admitted.querySelector('svg.readout__spark')).toBeNull()
  })

  it('lays out seven sections in two rows without Routing or audit panels', async () => {
    renderScreen()
    await screen.findByRole('region', { name: 'Plugins' })
    const sections = [...document.querySelectorAll('.grid > div > .region')]
      .map(node => node.getAttribute('aria-label'))
    expect(sections).toEqual([
      'Spend', 'Performance', 'Cache', 'Guardrails',
      'Control plane', 'Gateway bundle', 'Plugins',
    ])
    expect([...document.querySelectorAll('.grid > div')].map(node => node.className)).toEqual([
      'c3', 'c3', 'c3', 'c3', 'c3', 'c3', 'c3',
    ])
    for (const [name, action] of [
      ['Spend', 'Open Spend'], ['Cache', 'Open Cache'],
      ['Guardrails', 'Open Decisions'], ['Plugins', 'Open Plugins'],
    ]) {
      const head = document.querySelector(`.region[aria-label="${name}"] .region__head`)
      expect(head?.textContent).toContain(action)
    }
    for (const name of ['Performance', 'Cache', 'Guardrails', 'Control plane', 'Gateway bundle', 'Plugins']) {
      expect(document.querySelector(`.region[aria-label="${name}"] .region__foot`)).toBeNull()
    }
    expect(screen.queryByRole('region', { name: 'Routing' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Audit chain' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Recent admin actions' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open Routing' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Open Audit' })).toBeNull()
    expect(screen.queryByText('No admin actions recorded')).toBeNull()
  })

  it('offers five period buttons and selects one without refetching the snapshot', async () => {
    renderScreen()
    const group = await screen.findByRole('group', { name: 'Request path time window' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map(button => button.textContent)).toEqual(['1 min', '5 min', '1 hr', '1 day', '1 week'])
    expect(buttons[1]!.getAttribute('aria-pressed')).toBe('true')
    const callsBefore = hoisted.getCatalog.mock.calls.length
    fireEvent.click(buttons[4]!)
    expect(buttons[4]!.getAttribute('aria-pressed')).toBe('true')
    expect(buttons[1]!.getAttribute('aria-pressed')).toBe('false')
    expect(hoisted.getCatalog.mock.calls.length).toBe(callsBefore)
  })

})

/** the panels that used to be thin, silent or inconsistent. */
describe('the Overview panels', () => {
  it('wires Spend from consumption with the window, source and request count', async () => {
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })
    // The region paints before the queries settle; wait for its first value.
    await within(spend).findByText(/10 requests · live/)
    expect(within(spend).getAllByRole('term').map(node => node.textContent))
      .toEqual(['Today', 'Month to date', 'Top budget tag', 'Ledger rows'])
    // The daily window carries 10 live requests; the monthly window has no
    // entry, so it uses the shared named dash rather than a guessed total or
    // "not reported" prose.
    const absent = within(spend).getAllByText('—')
    expect(absent.length).toBeGreaterThan(0)
    expect(absent.every(node => node.getAttribute('title') === 'not reported')).toBe(true)
    // The top tag resolves its id to the configured name and names its share
    // of the daily hard limit.
    expect(within(spend).getByText(/Production · .*81\.0% of daily limit/)).toBeTruthy()
    expect(within(spend).queryByText(/bt-prod ·/)).toBeNull()
    expect(within(spend).queryByText(/not reported on this screen/)).toBeNull()
  })

  it('sums the root unit rows once, not every ancestor on the path', async () => {
    hoisted.getBudgets.mockResolvedValueOnce({
      version: 1, tags: [], rateLimits: [], exceptions: [],
      units: [
        { id: 'acme', kind: 'org', name: 'Acme', path: 'acme' },
        { id: 'd-eng', kind: 'department', name: 'Engineering', path: 'acme/eng', parentId: 'acme' },
      ],
      limits: [],
    })
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [
        { targetKind: 'unit', targetId: 'acme', window: 'monthly', windowStart: '2026-11-01', spentMicros: 1_000_000, requests: 10 },
        { targetKind: 'unit', targetId: 'd-eng', window: 'monthly', windowStart: '2026-11-01', spentMicros: 1_000_000, requests: 10 },
      ],
    })
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })
    // An ancestor-cumulative row carries the same money at every level, so the
    // month cell reads the root partition instead of counting the request once
    // per ancestor.
    expect(await within(spend).findByText(/USD1\.00 · 10 requests · live/)).toBeTruthy()
    expect(within(spend).queryByText(/USD2\.00/)).toBeNull()
  })

  it('reads the deepest unit rows when a window carries no root row', async () => {
    hoisted.getBudgets.mockResolvedValueOnce({
      version: 1, tags: [], rateLimits: [], exceptions: [],
      units: [
        { id: 'acme', kind: 'org', name: 'Acme', path: 'acme' },
        { id: 'd-eng', kind: 'department', name: 'Engineering', path: 'acme/eng', parentId: 'acme' },
        { id: 't-pay', kind: 'team', name: 'Payments', path: 'acme/eng/pay', parentId: 'd-eng' },
      ],
      limits: [],
    })
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [
        { targetKind: 'unit', targetId: 't-pay', window: 'daily', windowStart: '2026-11-18', spentMicros: 1_000_000, requests: 10 },
        { targetKind: 'unit', targetId: 'd-eng', window: 'daily', windowStart: '2026-11-18', spentMicros: 1_000_000, requests: 10 },
      ],
    })
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })
    // The team row is the only row with nothing below it in this window, so it
    // is the partition; the department row repeats the same request.
    expect(await within(spend).findByText(/USD1\.00 · 10 requests · live/)).toBeTruthy()
    expect(within(spend).queryByText(/USD2\.00/)).toBeNull()
  })

  it('shortens an unresolved top budget tag id instead of printing the full UUID', async () => {
    const missingTag = '827a0497-7f11-42eb-a33b-17e7bff1292b'
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [{ targetKind: 'budget_tag', targetId: missingTag, window: 'daily', windowStart: '2026-11-18', spentMicros: 81, requests: 10 }],
    })
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })

    expect(await within(spend).findByText(/827a0497… ·/)).toBeTruthy()
    expect(within(spend).queryByText(new RegExp(missingTag))).toBeNull()
  })

  it('moves Spend and Org limit to the budget window nearest the selected period', async () => {
    hoisted.getBudgets.mockResolvedValueOnce({
      version: 1, tags: [], rateLimits: [], exceptions: [],
      units: [{ id: 'acme', kind: 'org', name: 'Acme', path: 'acme' }],
      limits: [
        { id: 'd', orgId: 'acme', targetKind: 'unit', targetId: 'acme', window: 'daily', hardMicros: 1_000_000_000, anchorAt: '2026-11-18T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' },
        { id: 'w', orgId: 'acme', targetKind: 'unit', targetId: 'acme', window: 'weekly', hardMicros: 2_000_000_000, anchorAt: '2026-11-17T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' },
      ],
    })
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [
        { targetKind: 'unit', targetId: 'acme', window: 'daily', windowStart: '2026-11-18', spentMicros: 100_000_000, requests: 10 },
        { targetKind: 'unit', targetId: 'acme', window: 'weekly', windowStart: '2026-11-17', spentMicros: 500_000_000, requests: 50 },
      ],
    })
    renderScreen()
    // 5 min -> nearest shipped window with data is daily.
    expect(await screen.findByText('Org limit: 10.0%')).toBeTruthy()
    expect(screen.getByText('USD100.00 of USD1,000.00 · daily')).toBeTruthy()
    expect(screen.getByText(/Spend total: USD100\.00/)).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '1 week' }))
    await waitFor(() => expect(screen.getByText('Org limit: 25.0%')).toBeTruthy())
    expect(screen.getByText('USD500.00 of USD2,000.00 · weekly')).toBeTruthy()
    expect(screen.getByText(/Spend total: USD500\.00/)).toBeTruthy()
  })

  it('says N/A when the org has no org-level hard limit', async () => {
    renderScreen()
    expect(await screen.findByText('Org limit: N/A')).toBeTruthy()
    expect(screen.getByText('no org-level limit configured')).toBeTruthy()
  })

  it('measures the root unit ceiling against the whole-tree spend', async () => {
    hoisted.getBudgets.mockResolvedValueOnce({
      version: 1, tags: [], rateLimits: [], exceptions: [],
      units: [
        { id: 'acme', kind: 'org', name: 'Acme', path: 'acme' },
        { id: 'd-eng', kind: 'department', name: 'Engineering', path: 'acme/eng' },
      ],
      limits: [
        { id: 'l1', orgId: 'acme', targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', hardMicros: 1_000_000, warnMicros: 800_000, anchorAt: '2026-11-18T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' },
        { id: 'l2', orgId: 'acme', targetKind: 'unit', targetId: 'acme', window: 'monthly', hardMicros: 1_000_000_000, warnMicros: 800_000_000, anchorAt: '2026-11-01T00:00:00Z', createdAt: '2026-11-01T00:00:00Z' },
      ],
    })
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [
        { targetKind: 'budget_tag', targetId: 'bt-prod', window: 'daily', windowStart: '2026-11-18', spentMicros: 900_000, requests: 10 },
        { targetKind: 'unit', targetId: 'acme', window: 'monthly', windowStart: '2026-11-01', spentMicros: 250_000_000, requests: 40 },
      ],
    })
    renderScreen()
    expect(await screen.findByText('Org limit: 25.0%')).toBeTruthy()
    expect(screen.getByText('USD250.00 of USD1,000.00 · monthly')).toBeTruthy()
  })

  it('names a real zero with no priced requests instead of a bare currency amount', async () => {
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live',
      entries: [{ targetKind: 'budget_tag', targetId: 'bt-free', window: 'daily', windowStart: '2026-11-18', spentMicros: 0, requests: 0 }],
    })
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })
    expect(await within(spend).findByText('no settled cost · 0 requests priced')).toBeTruthy()
    expect(within(spend).getByText('bt-free · no settled cost')).toBeTruthy()
    expect(screen.getByText(/Spend total: no settled cost/)).toBeTruthy()
    // The delta still names the window, source and count — only the bare
    // currency zero is gone.
    expect(screen.getByText('daily window · live · 0 requests')).toBeTruthy()
  })

  it('names a missing consumption answer instead of inventing a total', async () => {
    hoisted.getBudgetConsumption.mockResolvedValueOnce({
      computedAt: '2026-11-18T09:00:00Z', timezone: 'UTC', source: 'live', entries: [],
    })
    renderScreen()
    const spend = await screen.findByRole('region', { name: 'Spend' })
    expect(await screen.findByText('no consumption reported')).toBeTruthy()
    // Three absent facts share one named marker (dash + "not reported" name),
    // not three spellings of absence.
    const absent = within(spend).getAllByText('—')
    expect(absent).toHaveLength(3)
    expect(absent.every(node => node.getAttribute('title') === 'not reported')).toBe(true)
  })


  it('confirms a refresh on the section head and closes the banner after three seconds', async () => {
    renderScreen()
    await screen.findByText('1 active of 2 issued')
    expect(document.querySelector('[title="When this screen last received data"]')).toBeNull()
    expect(document.querySelector('.refresh-banner')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const notice = await screen.findByText('Every panel refreshed — as fresh as its endpoint allows')
    const banner = notice.closest('.refresh-banner')
    expect(banner).not.toBeNull()
    expect(banner?.closest('.region--hero')).not.toBeNull()
    expect(banner?.getAttribute('role')).toBe('status')
    expect(banner?.getAttribute('aria-live')).toBe('polite')
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy()
    await waitFor(() => expect(document.querySelector('.refresh-banner')).toBeNull(), { timeout: 4_000 })
  })




})

/**
 * A failed refetch must be named on the panel even though React Query
 * still holds the previous, now-stale `data`. A 403 on an ungated catalog
 * read is a failure with an API code, not a "needs a capability" state.
 */
describe('the Overview read failures', () => {
  const failures = [
    ['forbidden', () => new ApiError(403, 'forbidden', 'Forbidden'), 'forbidden'],
    ['server-error', () => new ApiError(500, 'http_500', 'Internal Server Error'), 'http_500'],
    ['malformed', () => new SyntaxError("Unexpected token 'n', \"{not json\" is not valid JSON"), 'internal_error'],
  ] as const

  for (const [mode, makeError, code] of failures) {
    it(`names a failed ${mode} catalog refetch on the panel with a retry`, async () => {
      const catalog = await hoisted.getCatalog() as LoadedCatalog
      // First answer is fresh; the refetch triggered by Refresh fails. React
      // Query retains the first `data`, which is exactly the stale-data case.
      hoisted.getCatalog.mockResolvedValueOnce(catalog).mockRejectedValueOnce(makeError())
      renderScreen()
      expect(await screen.findByTitle('authorize — fault rate in band')).toBeTruthy()

      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))

      const error = await waitFor(() => {
        const found = document.querySelector('.state--error')
        if (found === null) throw new Error('no named error state was rendered')
        return found as HTMLElement
      })
      expect(error.getAttribute('role')).toBe('alert')
      expect(error.textContent).toContain(code)
      expect(within(error).getByRole('button', { name: 'Retry' })).toBeTruthy()
      expect(error.textContent).toContain('stale')
      // The stale gate numbers must not keep standing in for a fresh answer.
      expect(screen.queryByTitle('authorize — fault rate in band')).toBeNull()
    })
  }
})
