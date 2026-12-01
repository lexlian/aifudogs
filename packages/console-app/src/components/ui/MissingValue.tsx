/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { useUiLocale } from '../../app/locale-context.tsx'

/**
 * The single marker for "the control plane did not report this value".
 * The dash is never the only cue: the name and title both say what it means.
 */
export function MissingValue(): ReactNode {
  const { t } = useUiLocale()
  const label = t('console.common.notReported')
  return <span className="u-muted" title={label} aria-label={label}>—</span>
}
