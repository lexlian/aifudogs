/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { visibleScreens, railGroups } from '../../lib/manifest.ts'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface RailProps {
  readonly capabilities: readonly string[]
  readonly current: string
}

/** The rail is generated from the screen manifest; nothing here is bespoke. */
export function Rail({ capabilities, current }: RailProps): ReactNode {
  const { t } = useUiLocale()
  const groups = railGroups(visibleScreens(capabilities))
  return (
    <nav className="rail" aria-label={t('console.component.rail.consoleSections')}>
      {groups.map(group => (
        <div className="rail__group" key={group.name} data-group={group.name}>
          <div className="rail__label">{t(group.key)}</div>
          {group.items.map(screen => (
            <Link
              key={screen.id}
              to="/$screen"
              params={{ screen: screen.id }}
              className="rail__item"
              aria-current={screen.id === current ? 'page' : undefined}
            >
              <span>{t(screen.titleKey)}</span>
            </Link>
          ))}
        </div>
      ))}
    </nav>
  )
}
