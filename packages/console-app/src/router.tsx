/* SPDX-License-Identifier: Apache-2.0 */
import { Suspense, lazy } from 'react'
import type { ReactNode } from 'react'
import { Link, createRoute, createRootRoute, createRouter, redirect, useSearch } from '@tanstack/react-router'
import { AppShell } from './components/shell/AppShell.tsx'
import { ScreenHeading } from './components/shell/ScreenHeading.tsx'
import { ScreenFallback } from './components/shell/ScreenFallback.tsx'
import { ScreenErrorBoundary } from './components/shell/ScreenErrorBoundary.tsx'
import { Region } from './components/ui/Region.tsx'
import { StateBlock } from './components/ui/StateBlock.tsx'
import { useSession } from './app/session-context.ts'
import { useUiLocale } from './app/locale-context.tsx'
import { can, screenOf } from './lib/manifest.ts'
import type { ScreenDefinition } from './lib/manifest.ts'

/**
 * The screens are route chunks, not part of the shell.
 *
 * The shell — session, rail, top bar — is eager, because it is on every route.
 * A screen is fetched the first time its route is visited, so the initial
 * route carries the shell plus prose, not twelve screens' worth of tables and
 * editors. Each module exports the component by name, so `lazy` gets a tiny
 * adapter rather than a default export.
 */
const Overview = lazy(() => import('./screens/Overview.tsx').then(m => ({ default: m.Overview })))
const Keys = lazy(() => import('./screens/Keys.tsx').then(m => ({ default: m.Keys })))
const Organization = lazy(() => import('./screens/Organization.tsx').then(m => ({ default: m.Organization })))
const UserManagement = lazy(() => import('./screens/UserManagement.tsx').then(m => ({ default: m.UserManagement })))
const GatewayBundleConfig = lazy(() => import('./screens/GatewayBundleConfig.tsx').then(m => ({ default: m.GatewayBundleConfig })))
const Budgets = lazy(() => import('./screens/Budgets.tsx').then(m => ({ default: m.Budgets })))
const Spend = lazy(() => import('./screens/Spend.tsx').then(m => ({ default: m.Spend })))
const Audit = lazy(() => import('./screens/Audit.tsx').then(m => ({ default: m.Audit })))
const Egress = lazy(() => import('./screens/Egress.tsx').then(m => ({ default: m.Egress })))
const Settings = lazy(() => import('./screens/Settings.tsx').then(m => ({ default: m.Settings })))
const Routing = lazy(() => import('./screens/Routing.tsx').then(m => ({ default: m.Routing })))
const VirtualModels = lazy(() => import('./screens/VirtualModels.tsx').then(m => ({ default: m.VirtualModels })))
const Pricing = lazy(() => import('./screens/Pricing.tsx').then(m => ({ default: m.Pricing })))
const Cache = lazy(() => import('./screens/Cache.tsx').then(m => ({ default: m.Cache })))
const Plugins = lazy(() => import('./screens/Plugins.tsx').then(m => ({ default: m.Plugins })))
const Credential = lazy(() => import('./screens/Credential.tsx').then(m => ({ default: m.Credential })))
const ContentSafety = lazy(() => import('./screens/ContentSafety.tsx').then(m => ({ default: m.ContentSafety })))
const PendingScreen = lazy(() => import('./screens/PendingScreen.tsx').then(m => ({ default: m.PendingScreen })))

/**
 * The one home of the screen URL state.
 *
 * A screen reads its filters from the URL so a link is the whole state. The
 * tuple is the owner: `ScreenSearch`, `validateSearch` and the read/write
 * helpers below are all derived from it, so a key cannot be declared in one
 * place and dropped in another. Adding a key means adding one line here.
 */
export const SEARCH_KEYS = [
  'q', 'status', 'tab', 'actor', 'target', 'limit', 'since', 'until',
  'range', 'key', 'model', 'rule', 'surface', 'degraded', 'offset', 'seq',
  'sort', 'dir', 'mode', 'sourceType', 'source', 'bundleState', 'currency',
] as const

export type SearchKey = typeof SEARCH_KEYS[number]

/** The screen URL state. Every value is a string, because the URL carries strings. */
export type ScreenSearch = { readonly [K in SearchKey]?: string }

/**
 * A partial write. An explicit `undefined` removes the key, which is how a
 * drawer is closed or the first page's offset is cleared.
 */
export type SearchPatch = { readonly [K in SearchKey]?: string | undefined }

/**
 * Keep only the declared keys with a string value.
 *
 * TanStack drops any search key the validator does not return, so this is the
 * gate between an address bar and a screen: a key missing from `SEARCH_KEYS`
 * never reaches a screen.
 */
export function validateScreenSearch(search: Record<string, unknown>): ScreenSearch {
  const next: { [K in SearchKey]?: string } = {}
  for (const key of SEARCH_KEYS) {
    const value = search[key]
    if (typeof value === 'string') next[key] = value
  }
  return next
}

/** The declared keys of a patch, without the ones the caller did not name. */
function patchKeys(patch: SearchPatch): readonly SearchKey[] {
  return SEARCH_KEYS.filter(key => Object.hasOwn(patch, key))
}

/** A search object for a deep link: the patch as a full, validated search. */
export function searchFor(patch: SearchPatch): ScreenSearch {
  const next: { [K in SearchKey]?: string } = {}
  for (const key of patchKeys(patch)) {
    const value = patch[key]
    if (value !== undefined) next[key] = value
  }
  return next
}

/**
 * A patch of the current URL, for `navigate`.
 *
 * The spread of the previous search lives here and nowhere else, so a screen
 * cannot rebuild the URL by hand and forget a key. `undefined` deletes.
 */
export function patchSearch(screenId: string, patch: SearchPatch): {
  readonly to: '/$screen'
  readonly params: { readonly screen: string }
  readonly search: (previous: ScreenSearch) => ScreenSearch
} {
  return {
    to: '/$screen',
    params: { screen: screenId },
    search: (previous: ScreenSearch): ScreenSearch => {
      const next: { [K in SearchKey]?: string } = { ...previous }
      for (const key of patchKeys(patch)) {
        const value = patch[key]
        if (value === undefined) delete next[key]
        else next[key] = value
      }
      return next
    },
  }
}

/** The screen's search state, validated by the route. */
export function useScreenSearch(): ScreenSearch {
  return useSearch({ strict: false }) as ScreenSearch
}

const rootRoute = createRootRoute({ component: AppShell })

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  beforeLoad: () => { throw redirect({ to: '/$screen', params: { screen: 'overview' } }) },
})

const screenRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '$screen',
  validateSearch: validateScreenSearch,
  component: ScreenRoute,
})

const routeTree = rootRoute.addChildren([indexRoute, screenRoute])

/** The console router. The URL is the screen state. */
export const router = createRouter({ routeTree, basepath: '/console' })

function ScreenRoute(): ReactNode {
  const { screen: id } = screenRoute.useParams()
  const screen = screenOf(id)
  const session = useSession()
  const { t } = useUiLocale()

  // The capability gate is the shell's business and stays eager: a refused
  // screen must never cost a module fetch, and the refusal is not a loading
  // state. The server enforces the same capability on every request.
  if (!can(session.capabilities, screen.cap)) {
    return (
      <>
        <ScreenHeading
          id={screen.id}
          scope={session.scope}
        />
        <Region title={t('console.shell.router.notAvailableToYou')}>
          <StateBlock
            variant="forbidden"
            title={t('console.shell.router.thisScreenIsNotAvailableToYourSession')}
            body={<>{t('console.shell.router.yourSessionDoesNotCarry')} <code className="inline">{screen.cap}</code>{t('console.shell.router.theServerEnforcesThisOnEveryRequestTheRailOnlyAvoidsOfferingIt')}</>}
            capability={screen.cap ?? t('console.shell.router.anUnknownCapability')}
            action={<Link className="btn" to="/$screen" params={{ screen: 'overview' }}>{t('console.shell.router.backToOverview')}</Link>}
          />
        </Region>
      </>
    )
  }

  return (
    <ScreenErrorBoundary key={screen.id} title={screen.title} id={screen.id}>
      <Suspense fallback={<ScreenFallback title={screen.title} id={screen.id} />}>
        <Screen screen={screen} />
      </Suspense>
    </ScreenErrorBoundary>
  )
}

/**
 * The screen switch. Every branch is a lazy chunk under the one boundary.
 *
 * The case ids are asserted against `SCREENS` by `screen-identity.spec.ts`:
 * a manifest row without a case, or a case without a screen file, fails the
 * suite instead of silently rendering `PendingScreen`.
 */
function Screen({ screen }: { readonly screen: ScreenDefinition }): ReactNode {
  switch (screen.id) {
    case 'overview': return <Overview />
    case 'keys': return <Keys />
    case 'org': return <Organization />
    case 'gateway-bundle-config': return <GatewayBundleConfig />
    case 'user-management': return <UserManagement />
    case 'budgets': return <Budgets />
    case 'spend': return <Spend />
    case 'audit': return <Audit />
    case 'egress': return <Egress />
    case 'settings': return <Settings />
    case 'routing': return <Routing />
    case 'virtual-models': return <VirtualModels />
    case 'pricing': return <Pricing />
    case 'cache': return <Cache />
    case 'plugins': return <Plugins />
    case 'credential': return <Credential />
    case 'content-safety': return <ContentSafety />
    default: return <PendingScreen screen={screen} />
  }
}

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
