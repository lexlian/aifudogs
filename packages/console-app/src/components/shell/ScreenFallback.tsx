/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { Region } from '../ui/Region.tsx'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface ScreenFallbackProps {
  /** The screen the router is fetching, from the manifest — never a guess. */
  readonly title: string
  /** The route segment under `/console`, so the line names a URL. */
  readonly id: string
}

/**
 * What the reader sees while a screen's chunk is in flight. The shell — session, rail, top bar — is already on screen; only the
 * screen module is late, so this names the screen and says so. It reads no
 * endpoint and carries no numbers: an unloaded screen is not an empty one.
 */
export function ScreenFallback({ title, id }: ScreenFallbackProps): ReactNode {
  const { t } = useUiLocale()
  return (
    <Region title={title} question={t('console.component.screenfallback.screenModule')}>
      <div className="state state--empty" role="status" aria-busy="true" aria-live="polite">
        <div className="state__title">{t('console.component.screenfallback.loadingTitle', { title })}</div>
        <div className="state__body">
          {t('console.component.screenfallback.thisScreenIsDeliveredAsItsOwnModuleAndTheModuleHasNotArrivedYetNothingHasBeenReadFromTheServerSoThereIsNothingToReport')}
        </div>
        <div className="state__row"><span className="state__meta">/console/{id}</span></div>
      </div>
    </Region>
  )
}
