/* SPDX-License-Identifier: Apache-2.0 */
import type { ReactNode } from 'react'

/**
 * A tokenised `<pre>` — the one home of a code block.
 *
 * `scroll` bounds a long payload instead of letting it push the panel down;
 * `wrap` keeps a prose-like payload (a captured prompt) on screen. Both are
 * modifiers in `console.css`, so a call site passes no inline style.
 */
export function CodeBlock({ children, scroll = false, wrap = false, maxHeight }: {
  readonly children: ReactNode
  /** Scroll a long payload inside a bounded box. */
  readonly scroll?: boolean
  /** Preserve line breaks but wrap long lines. */
  readonly wrap?: boolean
  /** The box height, in pixels; only meaningful with `scroll`. */
  readonly maxHeight?: number
}): ReactNode {
  return (
    <pre
      className={`code-block${scroll ? ' code-block--scroll' : ''}${wrap ? ' code-block--wrap' : ''}`}
      style={maxHeight === undefined ? undefined : { maxHeight }}
    >
      {children}
    </pre>
  )
}
