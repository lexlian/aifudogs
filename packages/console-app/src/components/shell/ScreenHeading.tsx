/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import type { Scope } from '../../lib/api.ts'
import { useUiLocale } from '../../app/locale-context.tsx'
import { screenOf } from '../../lib/manifest.ts'
import { Chip } from '../ui/Chip.tsx'

/** The scope chain, widest first, without the empty levels. */
export function scopeChain(scope: Scope): readonly string[] {
  return [scope.orgId, scope.departmentId, scope.teamId, scope.projectId, scope.applicationId]
    .filter((part): part is string => part !== undefined && part.length > 0)
}

/**
 * The screen's name, for assistive tech and the document outline.
 *
 * The manifest owns the title, so the screen passes only its route id: a
 * renamed screen cannot leave a stale level-1 heading behind. The rail names
 * the screen, so there is no visible title header: the heading stays for
 * assistive tech (and the CDP sweep), and a delegated admin keeps the scope
 * marker that lived in that header.
 */
export function ScreenHeading({ id, scope }: {
  /** The screen's route id; `SCREENS` owns the visible name. */
  readonly id: string
  /** The caller's effective scope; only used to name a delegated grant. */
  readonly scope: Scope
}): ReactNode {
  const { t } = useUiLocale()
  return (
    <>
      <h1 className="visually-hidden">{t(screenOf(id).titleKey)}</h1>
      {scopeChain(scope).length > 1 ? (
        <div className="pagehead">
          <div className="pagehead__heading">
            <Chip
              kind="mute"
              icon={false}
              title={t('console.component.screenheading.aDelegatedAdminSAuthorityIsTheDeepestGrantItHoldsEveryListingIsNarrowedToThisSubtree')}
            >
              {t('console.component.screenheading.delegatedScope')}
            </Chip>
          </div>
        </div>
      ) : null}
    </>
  )
}
