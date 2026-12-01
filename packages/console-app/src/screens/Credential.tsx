/* SPDX-License-Identifier: Apache-2.0 */
import { useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Circle, RotateCcw, Save } from 'lucide-react'
import { useSession } from '../app/session-context.ts'
import { useUiLocale } from '../app/locale-context.tsx'
import { ApiError, changeCredential, readCredential } from '../lib/api.ts'
import { credentialAccepted, credentialRequirements } from '../lib/credential-policy.ts'
import { ScreenHeading } from '../components/shell/ScreenHeading.tsx'
import { BusyButton } from '../components/ui/BusyButton.tsx'
import { Callout } from '../components/ui/Callout.tsx'
import { MissingValue } from '../components/ui/MissingValue.tsx'
import { Region } from '../components/ui/Region.tsx'
import { StateBlock } from '../components/ui/StateBlock.tsx'
import { useToast } from '../components/ui/Toast.tsx'

/** Render one instant in the browser's locale; absence is drawn by MissingValue. */
function when(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

/**
 * Change credential — the signed-in principal's own console sign-in secret.
 *
 * The server stores only an Argon2id hash; this page explains the rules before
 * the round trip and never echoes the credential back. SSO and the admin API
 * token are separate credentials and are not touched here.
 */
export function Credential(): ReactNode {
  const session = useSession()
  const { t } = useUiLocale()
  const { toast } = useToast()
  const client = useQueryClient()
  const [credential, setCredential] = useState('')
  const [confirm, setConfirm] = useState('')
  const status = useQuery({ queryKey: ['credential'], queryFn: ({ signal }) => readCredential(signal) })
  const mutation = useMutation({
    mutationFn: () => changeCredential(credential, confirm),
    onSuccess: (result) => {
      client.setQueryData(['credential'], result)
      setCredential('')
      setConfirm('')
      toast(t('console.screen.credential.consoleCredentialUpdated'))
    },
    onError: (cause) => {
      toast(cause instanceof ApiError ? cause.message : t('console.screen.credential.theCredentialWasNotChanged'), 'danger')
    },
  })
  const principalId = session.subject.principalId
  const requirements = credentialRequirements(principalId, credential)
  const mismatch = confirm.length > 0 && confirm !== credential
  const ready = credentialAccepted(principalId, credential) && confirm === credential

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (!ready || mutation.isPending) return
    mutation.mutate()
  }

  const reset = (): void => {
    setCredential('')
    setConfirm('')
  }

  return (
    <>
      <ScreenHeading id="credential" scope={session.scope} />

      <div className="stack">
        <Region title={t('console.screen.credential.yourCredential')}>
          {status.isPending
            ? <StateBlock variant="loading" title={t('console.screen.credential.readingTheCredentialState')} />
            : status.isError
              ? (
                <StateBlock
                  variant="error"
                  title={t('console.screen.credential.theCredentialStateCouldNotBeRead')}
                  body={t('console.screen.credential.theFormIsStillUsableAChangeWillReportItsOwnResult')}
                  action={<button className="btn" type="button" onClick={() => { void status.refetch() }}>{t('console.common.retry')}</button>}
                />
              )
              : (
                <>
                  <p style={{ margin: 0 }}>
                    {status.data.hasCredential
                      ? <>{t('console.screen.credential.aLocalConsoleCredentialIsStoredFor')} <strong>{principalId}</strong>{t('console.screen.credential.lastChanged')} {status.data.updatedAt === undefined ? <MissingValue /> : when(status.data.updatedAt)}.</>
                      : <>{t('console.screen.credential.noLocalCredentialIsStoredFor')} <strong>{principalId}</strong> {t('console.screen.credential.yetTheConfiguredConsoleCredentialStillWorksUntilYouSetOne')}</>}
                  </p>
                  <p className="u-label" style={{ margin: 'var(--afd-s2) 0 0' }}>
                    {t('console.screen.credential.onlyTheArgon2idHashIsStoredTheCredentialItselfIsNeverKeptOrShownAgain')}
                  </p>
                </>
              )}
        </Region>

        <Region title={t('console.screen.credential.title')}>
          <Callout variant="info" title={t('console.screen.credential.thisIsTheConsoleSignInCredential')}>
            {t('console.screen.credential.itIsUsedWithYourPrincipalOnALoopbackControlPlaneSsoAndTheAdminApiTokenAreSeparateCredentialsAndAreUnchanged')}
          </Callout>

          <form onSubmit={submit} style={{ marginTop: 'var(--afd-s4)' }}>
            <div className="credential-layout">
              <div className="credential-fields">
                <div className="field">
                  <label htmlFor="new-credential">{t('console.screen.credential.newCredential')}</label>
                  <input
                    className="input input--mono"
                    id="new-credential"
                    type="password"
                    autoComplete="new-password"
                    value={credential}
                    onChange={event => setCredential(event.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="confirm-credential">{t('console.screen.credential.confirmCredential')}</label>
                  <input
                    className="input input--mono"
                    id="confirm-credential"
                    type="password"
                    autoComplete="new-password"
                    value={confirm}
                    onChange={event => setConfirm(event.target.value)}
                    aria-invalid={mismatch}
                    aria-describedby={mismatch ? 'credential-mismatch' : undefined}
                  />
                </div>
                {mismatch ? (
                  <p id="credential-mismatch" className="u-label" style={{ color: 'var(--afd-danger)', margin: 0 }}>
                    {t('console.screen.credential.theConfirmationDoesNotMatchTheNewCredential')}
                  </p>
                ) : null}
              </div>

              <div className="credential-guidance">
                <p className="u-label" style={{ margin: '0 0 var(--afd-s2)' }}>{t('console.screen.credential.theCredentialMustHave')}</p>
                <ul className="credential-rules" aria-live="polite">
                  {requirements.map(requirement => (
                    <li key={requirement.id} data-ok={requirement.ok}>
                      {requirement.ok ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}
                      <span>{requirement.label}</span>
                    </li>
                  ))}
                  <li data-ok={confirm.length > 0 && !mismatch}>
                    {confirm.length > 0 && !mismatch ? <Check aria-hidden="true" /> : <Circle aria-hidden="true" />}
                    <span>{t('console.screen.credential.theConfirmationMatches')}</span>
                  </li>
                </ul>
              </div>
            </div>

            <div className="filterbar" style={{ marginTop: 'var(--afd-s4)' }}>
              <BusyButton
                className="btn btn--primary"
                type="submit"
                busy={mutation.isPending}
                busyLabel={t('console.screen.budgets.saving')}
                icon={<Save size={12} aria-hidden="true" />}
                disabled={!ready}
              >
                {t('console.screen.credential.saveCredential')}
              </BusyButton>
              <button className="btn btn--primary" type="button" onClick={reset} disabled={mutation.isPending}>
                <RotateCcw size={12} aria-hidden="true" /> {t('console.screen.egress.reset')}
              </button>
            </div>
          </form>
        </Region>
      </div>
    </>
  )
}
