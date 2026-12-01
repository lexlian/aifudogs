/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

export interface FilterChipProps {
  readonly label: string
  readonly onRemove: () => void
}

/** A removable active filter. The label names the fact; the button removes it. */
export function FilterChip({ label, onRemove }: FilterChipProps): ReactNode {
  const { t } = useUiLocale()
  return (
    <span className="filter-chip">
      {label}
      <button type="button" onClick={onRemove} aria-label={t('console.component.filterchip.removeFilterLabel', { label })}>×</button>
    </span>
  )
}
