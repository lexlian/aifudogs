// SPDX-License-Identifier: Apache-2.0
/**
 * gate: the four states come from one primitive.
 *
 * A hand-written "No …" paragraph is an empty state without the icon, title,
 * body and action skeleton. The screens are scanned for that shape, and the
 * migrated panels are asserted to use `StateBlock` so a refactor cannot put
 * the paragraph back.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const screens = join(root, 'src', 'screens')

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      yield* sources(full)
    } else if (/\.tsx?$/.test(entry)) {
      yield full
    }
  }
}

/** A muted/label paragraph whose text opens with "No …". */
const BESPOKE_EMPTY = /<p\b[^>]*className="u-(?:label|muted)"[^>]*>\s*No\s/

describe('one empty state primitive', () => {
  it('has no bespoke "No …" empty paragraph in a screen', () => {
    const offenders: string[] = []
    for (const file of sources(screens)) {
      if (BESPOKE_EMPTY.test(readFileSync(file, 'utf8'))) offenders.push(file.slice(root.length))
    }
    expect(offenders).toEqual([])
  })

  it('renders the migrated empty states through StateBlock', () => {
    const expected: Array<[string, RegExp]> = [
      ['src/screens/Cache.tsx', /<StateBlock variant="empty" title=\{t\('console\.screen\.cache\.noLintHasRunInThisSession'\)\} \/>/],
      ['src/screens/Cache.tsx', /<StateBlock variant="empty" title=\{t\('console\.screen\.cache\.noAdvisorQueryHasRunInThisSession'\)\} \/>/],
      // The detector-pack state distinguishes a pending read from a genuinely
      // empty pack, so the variant is computed rather than literal (C8).
      ['src/screens/ContentSafety.tsx', /<StateBlock variant=\{[^}]+\} title=\{t\('console\.screen\.contentsafety\.noDataPlaneHasReportedItsDetectorPackYet'\)\} \/>/],
      ['src/screens/Keys.tsx', /<StateBlock variant="empty" title=\{t\('console\.screen\.keys\.noModelResolves'\)\}/],
      ['src/screens/Keys.tsx', /<StateBlock variant="empty" title=\{t\('console\.screen\.keys\.noOperationGranted'\)\}/],
      ['src/components/ui/GateDrawer.tsx', /<StateBlock variant="empty" title=\{t\('console\.component\.gatedrawer\.noSeriesReported'\)\} \/>/],
    ]
    for (const [path, pattern] of expected) {
      expect(readFileSync(join(root, path), 'utf8'), path).toMatch(pattern)
    }
  })
})
