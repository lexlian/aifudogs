/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { LogIn } from 'lucide-react'
import { bootstrapSession, ApiError } from '../../lib/api.ts'
import { takeBootstrapFailure } from '../../lib/bootstrap.ts'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface LoginProps {
  readonly onSignedIn: () => void
}

/**
 * The sign-in surface.
 *
 * A loopback control plane accepts the bootstrap admin token, the configured
 * `controlPlane.login` credential, or a stored per-principal credential here;
 * the server sets the HttpOnly cookie, so the secret is never stored by the
 * SPA. A non-loopback deployment must use SSO.
 */
export function Login({ onSignedIn }: LoginProps): ReactNode {
  const { t } = useUiLocale()
  const [token, setToken] = useState('')
  const [principal, setPrincipal] = useState('')
  const [busy, setBusy] = useState(false)
  // The control plane owns whether SSO exists; the card asks once and only
  // offers the button when the deployment configured an OIDC client.
  const [ssoConfigured, setSsoConfigured] = useState(false)
  // A failed fragment sign-in (the CLI handed the console a token the server
  // refused) is shown where the operator will type instead of vanishing.
  const [error, setError] = useState<string | null>(() => takeBootstrapFailure() ?? null)

  useEffect(() => {
    const controller = new AbortController()
    void fetch('/admin/oidc/status', { credentials: 'same-origin', signal: controller.signal })
      .then(response => response.ok ? response.json() as Promise<{ configured?: unknown }> : undefined)
      .then(body => {
        if (body?.configured === true) setSsoConfigured(true)
      })
      .catch(() => {
        // No status is not a reason to offer a button that would fail.
      })
    return () => { controller.abort() }
  }, [])

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (token.trim().length === 0) return
    setBusy(true)
    setError(null)
    try {
      await bootstrapSession(token.trim(), principal)
      onSignedIn()
    } catch (cause) {
      setError(cause instanceof ApiError
        ? `${cause.code}: ${cause.message}`
        : t('console.component.login.theControlPlaneDidNotAnswer'))
    } finally {
      setBusy(false)
    }
  }

  const sso = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const response = await fetch('/admin/oidc/begin', { method: 'POST', credentials: 'same-origin' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const body = (await response.json()) as { url?: string }
      if (body.url === undefined) throw new Error(t('console.component.login.theControlPlaneDidNotReturnAnAuthorizationUrl'))
      window.location.assign(body.url)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('console.component.login.ssoIsNotConfigured'))
      setBusy(false)
    }
  }

  return (
    <main className="login">
      <div className="login__card">
        <div className="login__mark">aifudogs</div>
        <h1 className="login__title">{t('console.component.login.adminConsole')}</h1>
        <p className="login__body">
          {t('console.component.login.signInThroughYourIdentityProviderWithAConsoleCredentialOnALoopbackControlPlaneOrWithAOneTimeTokenIssuedWhenAUserWasCreated')}
        </p>

        <form className="login__form" onSubmit={(event) => { void submit(event) }}>
          <div className="field">
            <label htmlFor="login-principal">{t('console.component.login.principalOrUsername')}</label>
            <input
              className="input input--mono"
              id="login-principal"
              type="text"
              autoComplete="username"
              value={principal}
              onChange={event => setPrincipal(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="login-credential">{t('console.component.login.credential')}</label>
            <input
              className="input input--mono"
              id="login-credential"
              type="password"
              autoComplete="off"
              value={token}
              onChange={event => setToken(event.target.value)}
            />
          </div>
          <button className="btn btn--primary" type="submit" disabled={busy || token.trim().length === 0}>
            <LogIn size={12} aria-hidden="true" />{busy ? t('console.component.login.signingIn') : t('console.component.login.signIn')}
          </button>
          {ssoConfigured ? (
            <button className="btn" type="button" disabled={busy} onClick={() => { void sso() }}>
              {t('console.component.login.signInWithSso')}
            </button>
          ) : null}
          {error !== null ? <div className="login__error" role="alert">{error}</div> : null}
        </form>
      </div>
    </main>
  )
}
