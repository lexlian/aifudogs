/* SPDX-License-Identifier: Apache-2.0 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Outlet, useLocation } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ApiError, getSession, getSettings, signOut } from '../../lib/api.ts'
import type { Session } from '../../lib/api.ts'
import { configureLocale } from '../../lib/format.ts'
import { SessionContext } from '../../app/session-context.ts'
import { useUiLocale } from '../../app/locale-context.tsx'
import { Login } from './Login.tsx'
import { applyLiveEvent, useLiveChannel } from '../../app/live.ts'
import type { SseEvent } from '../../app/live.ts'
import { createThrottle } from '../../app/throttle.ts'
import { screenOf } from '../../lib/manifest.ts'
import { Rail } from './Rail.tsx'
import { TopBar } from './TopBar.tsx'
import { StateBlock } from '../ui/StateBlock.tsx'
import { Region } from '../ui/Region.tsx'

const SESSION_KEY = ['session'] as const

/** A burst of live events must not become a refetch per event: each refetch of
 * the audit read writes an admin audit row. One refresh per 10 s is enough for
 * a notification channel whose own contract says freshness, not correctness. */
const REFRESH_WINDOW_MS = 10_000

/** The authenticated shell: session, rail, top bar, and the screen outlet. */
export function AppShell(): ReactNode {
  const queryClient = useQueryClient()
  const { t } = useUiLocale()
  const location = useLocation({ select: state => state.pathname })
  const refresh = useRef(createThrottle(REFRESH_WINDOW_MS))
  useEffect(() => () => refresh.current.dispose(), [])
  const live = useLiveChannel(useCallback((event: SseEvent) => {
    applyLiveEvent(queryClient, event, () => {
      refresh.current.trigger(() => { void queryClient.invalidateQueries() })
    })
  }, [queryClient]))
  const sessionQuery = useQuery({
    queryKey: SESSION_KEY,
    queryFn: ({ signal }) => getSession(signal),
    retry: (failureCount, error) => {
      // An explicit HTTP answer (401/403/500) is final. Only transport
      // failures get a short bounded retry so one network blip cannot look
      // like a sign-out to the operator.
      if (error instanceof ApiError) return false
      return failureCount < 2
    },
    retryDelay: 150,
    refetchOnWindowFocus: false,
    staleTime: 60_000,
  })

  // The Settings screen renders this same key, so the shell's read is cached
  // rather than a second network request. It is never a gate on painting the
  // shell: until it resolves, format.ts keeps its historical defaults.
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: ({ signal }) => getSettings(signal),
    enabled: sessionQuery.data !== undefined,
  })
  useEffect(() => {
    const locale = settings.data?.locale
    if (locale !== undefined) configureLocale(locale)
  }, [settings.data?.locale])

  // A route change is a context change. Move focus to the main region so a
  // screen reader announces the new screen instead of leaving focus in the rail.
  useEffect(() => {
    document.getElementById('view')?.focus({ preventScroll: true })
  }, [location])

  // The tab names the screen too: the URL is the screen state, so a route
  // change retitles the tab from the manifest, never a second list of titles.
  useEffect(() => {
    document.title = `${t(screenOf(currentScreen(location)).titleKey)} — ${t('console.component.appshell.aifudogsAdminConsole')}`
  }, [location, t])

  const onSignedIn = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: SESSION_KEY })
  }, [queryClient])

  const [signingOut, setSigningOut] = useState(false)
  const onSignOut = useCallback(() => {
    setSigningOut(true)
    void signOut()
      .catch(() => undefined)
      .finally(() => {
        queryClient.setQueryData(SESSION_KEY, undefined)
        void queryClient.resetQueries({ queryKey: SESSION_KEY })
        setSigningOut(false)
      })
  }, [queryClient])

  if (sessionQuery.isPending) return <BootScreen />
  if (sessionQuery.isError) {
    if (isNoSession(sessionQuery.error)) {
      return <Login onSignedIn={onSignedIn} />
    }
    const error = sessionQuery.error
    return (
      <main className="login">
        <Region title={t('console.component.appshell.theConsoleCouldNotStart')}>
          <StateBlock
            variant="error"
            title={t('console.component.appshell.theSessionOracleDidNotAnswer')}
            {...(error instanceof Error ? { body: error.message } : {})}
            code={error instanceof ApiError ? error.code : 'session_unavailable'}
            {...(error instanceof ApiError ? { requestId: error.requestId } : {})}
            action={<button className="btn" type="button" onClick={() => { void sessionQuery.refetch() }}>{t('console.common.retry')}</button>}
          />
        </Region>
      </main>
    )
  }

  const session: Session = sessionQuery.data
  const current = currentScreen(location)
  return (
    <SessionContext.Provider value={session}>
      <a className="skiplink" href="#view">{t('console.component.appshell.skipToContent')}</a>
      <div className="app">
        <TopBar
          session={session}
          refreshedAt={sessionQuery.dataUpdatedAt}
          live={live.connected}
          lastEventAt={live.lastEventAt}
          onSignOut={onSignOut}
          signingOut={signingOut}
          screenTitle={t(screenOf(current).titleKey)}
          deployEnv={settings.data?.deployEnv}
          deployVersion={settings.data?.version}
          gatewayBundleVersion={settings.data?.gatewayBundleVersion}
        />
        <Rail capabilities={session.capabilities} current={current} />
        <main className="main" id="main">
          <div className="main__inner" id="view" tabIndex={-1}>
            <Outlet />
          </div>
        </main>
      </div>
    </SessionContext.Provider>
  )
}

/**
 * The session oracle's failure modes. Only "there is no session to build the
 * shell with" drops the operator to the sign-in card. An application fault
 * (500/403), an aborted request or a generic error keeps the error page, so a
 * healthy session is never disguised as a logout.
 */
function isNoSession(error: unknown): boolean {
  if (error instanceof ApiError) return error.unauthenticated
  // A stopped or unreachable control plane makes fetch() reject: request()
  // only maps HTTP !ok responses into ApiError, so a transport rejection means
  // no HTTP answer from the oracle and no session to restore. Aborts are
  // cancellations, not a lost session, and are deliberately excluded.
  if (error instanceof TypeError) return error.name !== 'AbortError'
  return false
}

function currentScreen(pathname: string): string {
  const last = pathname.split('/').filter(Boolean).pop()
  return last === undefined || last.length === 0 ? 'overview' : last
}

function BootScreen(): ReactNode {
  const { t } = useUiLocale()
  return (
    <main className="login">
      <div className="login__card" aria-busy="true">
        <div className="login__mark">aifudogs</div>
        <p className="login__body">{t('console.component.appshell.readingTheAdminSession')}</p>
      </div>
    </main>
  )
}
