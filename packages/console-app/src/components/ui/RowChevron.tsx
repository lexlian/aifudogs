/* SPDX-License-Identifier: Apache-2.0 */
import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'

/**
 * The one row-navigation affordance. Decorative by design: the row's link or
 * button carries the accessible name, so the chevron never adds a second
 * target or competes with the row action for focus.
 */
export function RowChevron(): ReactNode {
  return <ChevronRight className="rowlink__chevron" size={13} aria-hidden="true" />
}
