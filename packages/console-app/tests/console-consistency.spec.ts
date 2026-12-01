// SPDX-License-Identifier: Apache-2.0
/**
 * Consistency gate for the console UI convergence.
 *
 * The audit found one fact with several homes: six sort headers, four
 * chevrons, two callout stylesheets and three filter idioms. These scans
 * assert the *shape* of each convergence, so a new screen cannot quietly
 * invent a fifth dialect. Behaviour is covered by the screen specs.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const src = join(root, 'src')
const css = readFileSync(join(src, 'styles/console.css'), 'utf8')

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) yield* sources(full)
    else if (/\.tsx?$/.test(entry)) yield full
  }
}

/** Source files that may own a given primitive. */
/** Comments explain a contract; only executable markup is a violation. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

function offenders(pattern: RegExp, owner: string): string[] {
  const found: string[] = []
  for (const file of sources(src)) {
    if (file.endsWith(join(...owner.split('/')))) continue
    if (pattern.test(stripComments(readFileSync(file, 'utf8')))) found.push(file.slice(root.length))
  }
  return found
}

describe('one widget per fact', () => {
  it('has exactly one sort header and one aria-sort contract', () => {
    expect(offenders(/function (?:Draft)?SortHeader\b/, 'components/ui/SortHeader.tsx')).toEqual([])
    expect(offenders(/aria-sort=/, 'components/ui/SortHeader.tsx')).toEqual([])
  })

  it('has one row chevron', () => {
    expect(offenders(/function RowChevron\b/, 'components/ui/RowChevron.tsx')).toEqual([])
  })

  it('keeps callout markup on the Callout primitive', () => {
    expect(offenders(/className="callout[ "-]/, 'components/ui/Callout.tsx')).toEqual([])
  })

  it('keeps chip markup on the Chip primitive', () => {
    expect(offenders(/chip chip--mute/, 'components/ui/Chip.tsx')).toEqual([])
  })

  it('has one shell scrolling rule, with no screen-id exception', () => {
    expect(offenders(/app--fluid|main--fluid/, 'never')).toEqual([])
  })

  it('declares every toast tone it uses', () => {
    const toast = readFileSync(join(src, 'components/ui/Toast.tsx'), 'utf8')
    expect(toast).toContain("'ok' | 'warn' | 'danger'")
    expect(css).toContain('.toast--warn')
  })
})

describe('one stylesheet recipe per widget', () => {
  it('declares the type and radius scales once', () => {
    expect([...css.matchAll(/font-size: \d+(?:\.\d+)?px/g)]).toEqual([])
    expect(css).not.toContain('border-radius: 999px')
    expect(css).toContain('--afd-radius-pill: 999px')
    expect(css).toContain('font-size: var(--afd-fs-display)')
  })

  it('has no dead filter recipe or duplicate callout block', () => {
    expect(css).not.toMatch(/^\.chipfilter/m)
    expect([...css.matchAll(/^\.callout \{/gm)].length).toBe(1)
  })

  it('keeps table headers visible while the document scrolls', () => {
    expect(css).toContain('.tbl thead th { position: sticky')
  })

  it('does not let raw spacing literals grow', () => {
    // The remaining 44 values are deliberate sub-scale offsets (1-12px and
    // a few absolute positions). New spacing must use --afd-s1 .. --afd-s7.
    const count = [...css.matchAll(/\b(?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|bottom|left|right|block|inline))?:\s*-?\d+(?:\.\d+)?px/g)].length
    expect(count).toBeLessThanOrEqual(44)
  })
})

describe('responsive layout', () => {
  it('does not let inline fixed widths grow', () => {
    // The wide search inputs called out in the audit (380/280/340/220px) are
    // gone. Seven small control widths remain; one of them is a flex item with
    // maxWidth: '100%'. A new fixed width must use a class, not an inline style.
    const found: string[] = []
    for (const file of sources(src)) {
      const source = readFileSync(file, 'utf8')
      if (/style=\{\{[^}]*\bwidth:\s*(?:['"]?\d+(?:\.\d+)?(?:px|rem|em|ch)['"]?|\d+)\b/.test(source)) {
        found.push(file.slice(root.length))
      }
    }
    expect(found.length).toBeLessThanOrEqual(7)
  })
})
