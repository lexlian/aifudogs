/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import type { UseQueryResult } from '@tanstack/react-query'
import { ApiError } from '../../lib/api.ts'
import { StateBlock } from './StateBlock.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface QueryStateOptions {
  /** The subject, in operator language: “the catalog”, “the audit trail”. */
  readonly subject: string
  /**
   * The capability the read needs. When present, a 403 is the named
   * `forbidden` capability state. When absent, a 403 on an ungated read is a
   * failure and renders the named `.state--error` with the API code.
   */
  readonly capability?: string
}

/**
 * The four states for a read.
 *
 * Returns `null` only when the caller should render fresh data. An error is
 * checked first — React Query keeps `data` on a failed refetch, so a panel
 * that asked for data first would keep painting stale numbers. Every
 * other path is one of loading, forbidden, not configured, or error. Treating
 * “the endpoint is not configured” as an error would make a missing subsystem
 * look broken; treating it as empty would make it look like zero. It is its
 * own state.
 */
export function queryState<T>(query: UseQueryResult<T, Error>, options: QueryStateOptions): ReactNode | null {
  const { t } = useUiLocale()
  // `isRefetchError` is covered by `isError` in React Query v5, but naming it
  // documents the case this guard exists for: status becomes `error` while
  // `data` still holds the previous, now-stale answer.
  if (query.isError || query.isRefetchError) return queryError(query, options)
  if (query.isPending) {
    return <StateBlock variant="loading" title={t('console.component.querystate.readingSubject', { subject: options.subject })} body={t('console.component.querystate.thisPanelShowsOnlyWhatTheControlPlaneReturns')} />
  }
  return null
}

/** The error rendering alone, for a mutation or a mixed panel. */
export function queryError<T>(query: UseQueryResult<T, Error>, options: QueryStateOptions): ReactNode {
  const { t } = useUiLocale()
  const error = query.error ?? new Error(t('console.component.login.theControlPlaneDidNotAnswer'))
  // A 403 is a named capability state only when the caller declared the read
  // capability-gated. On an ungated read (the Overview catalog, for example)
  // it is a failed read and must be named as `.state--error` with its API code.
  if (error instanceof ApiError && error.forbidden && options.capability !== undefined) {
    return (
      <StateBlock
        variant="forbidden"
        title={t('console.component.querystate.subjectIsNotAvailableToYourSession', { subject: capitalize(options.subject) })}
        body={t('console.component.querystate.theServerRefusedTheReadThePanelDoesNotCacheAnotherCallerSAnswer')}
        capability={options.capability}
      />
    )
  }
  if (isNotConfigured(error)) {
    return <StateBlock variant="not_configured" title={t('console.component.querystate.subjectIsNotConfigured', { subject: capitalize(options.subject) })} body={error.message} />
  }
  // React Query keeps `data` on a failed refetch. Name that freshness instead
  // of letting the caller paint the previous answer as current.
  const stale = query.data !== undefined || query.isRefetchError
  return (
    <StateBlock
      variant="error"
      title={stale
        ? t('console.component.querystate.subjectCouldNotBeRefreshed', { subject: capitalize(options.subject) })
        : t('console.component.querystate.subjectCouldNotBeRead', { subject: capitalize(options.subject) })}
      body={(
        <>
          <span>{error.message}</span>
          {stale
            ? <span className="state__meta">{t('console.component.querystate.theNumbersThisPanelLastShowedAreStaleTheyAreNotAFreshAnswer')}</span>
            : null}
        </>
      )}
      code={error instanceof ApiError ? error.code : 'internal_error'}
      {...(error instanceof ApiError ? { requestId: error.requestId } : {})}
      action={<button className="btn" type="button" onClick={() => { void query.refetch() }}>{t('console.common.retry')}</button>}
    />
  )
}

/** Whether an API error means “this subsystem has not been wired yet”. */
export function isNotConfigured(error: Error): boolean {
  return /not configured|not reported|has not reported|no policy bundle|not implemented/i.test(error.message)
}

function capitalize(value: string): string {
  return value.length === 0 ? value : `${value[0]!.toUpperCase()}${value.slice(1)}`
}
