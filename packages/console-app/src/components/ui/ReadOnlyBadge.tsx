/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'
import { LockKeyhole } from 'lucide-react'
import { useUiLocale } from '../../app/locale-context.tsx'

/** One convention for "this surface is a read-only snapshot". */
export function ReadOnlyBadge({ label }: { readonly label?: string }): ReactNode {
  const { t } = useUiLocale()
  const text = label ?? t('console.component.readonlybadge.readOnly')
  return (
    <span className="read-only-badge">
      <LockKeyhole size={12} aria-hidden="true" />
      {text}
    </span>
  )
}
