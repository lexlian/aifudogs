/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'

const CLASSES = {
  sm: 'section-spacer section-spacer--sm',
  md: 'section-spacer',
  lg: 'section-spacer section-spacer--lg',
} as const

/** A tokenised vertical gap — replaces inline marginTop/height spacer divs. */
export function SectionSpacer({ size = 'md' }: {
  /** The gap scale step: `sm` is one step tighter than the default. */
  readonly size?: keyof typeof CLASSES
}): ReactNode {
  return <div aria-hidden="true" className={CLASSES[size]} />
}
