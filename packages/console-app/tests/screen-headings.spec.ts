// SPDX-License-Identifier: Apache-2.0
/**
 * gate: `SCREENS[].title` is the only owner of a screen's name.
 *
 * Every router case maps to a screen file; a heading in that file names the
 * screen by id, and a literal `title=` is allowed only when it equals the
 * manifest row. The count keeps a screen from losing its level-1 heading.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SCREENS, screenOf } from '../src/lib/manifest.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

const router = read('../src/router.tsx')
const heading = read('../src/components/shell/ScreenHeading.tsx')
const screensDir = fileURLToPath(new URL('../src/screens', import.meta.url))

/** The lazy import map: component name -> file name. */
const files = new Map([...router.matchAll(/const ([A-Za-z]+) = lazy\(\(\) => import\('\.\/screens\/([A-Za-z]+)\.tsx'\)/g)]
  .map(match => [match[1]!, match[2]!] as const))

/** Every case in the screen switch: id -> component name. */
const cases = [...router.matchAll(/case '([a-z][a-z-]*)':\s*return\s*<([A-Za-z]+)\s*\/>/g)]
  .map(match => ({ id: match[1]!, component: match[2]! }))

const HEADING = /<ScreenHeading\b[^>]*\/>/g

describe('screen titles derive from SCREENS', () => {
  it('resolves the heading through the manifest', () => {
    expect(heading).toContain('screenOf(id)')
    expect(heading).not.toContain('readonly title')
  })

  it('maps every router case to its screen file', () => {
    expect(cases).toHaveLength(SCREENS.length)
    for (const entry of cases) {
      const file = files.get(entry.component)
      expect(file, `${entry.id} -> ${entry.component}`).toBeDefined()
      expect(existsSync(join(screensDir, `${file}.tsx`)), `${entry.id} -> ${file}.tsx`).toBe(true)
      expect(screenOf(entry.id).id).toBe(entry.id)
    }
  })

  it('passes each screen its id, and any literal title still matches the manifest', () => {
    const literals: string[] = []
    let headings = 0
    for (const [component, file] of files) {
      const entry = cases.find(candidate => candidate.component === component)
      const source = readFileSync(join(screensDir, `${file}.tsx`), 'utf8')
      for (const tag of source.match(HEADING) ?? []) {
        headings += 1
        const literalTitle = /title="([^"]*)"/.exec(tag)
        const literalId = /id="([^"]*)"/.exec(tag)
        if (literalTitle !== null) {
          literals.push(`${file}.tsx -> ${literalTitle[1]}`)
          if (entry !== undefined) expect(literalTitle[1], `${file}.tsx`).toBe(screenOf(entry.id).title)
        }
        if (literalId !== null) {
          expect(entry, `${file}.tsx`).toBeDefined()
          expect(literalId[1], `${file}.tsx`).toBe(entry!.id)
        } else {
          // The not-built fallback passes its own manifest row.
          expect(tag, `${file}.tsx`).toContain('id={screen.id}')
        }
      }
    }
    // Every screen keeps its level-1 heading; Organization renders two panels.
    expect(headings).toBe(19)
    expect(literals).toEqual([])
  })

  it('names the refused screen from the manifest row', () => {
    expect(router).toContain('id={screen.id}')
    expect(router).not.toMatch(/<ScreenHeading\s+title=/)
  })

  it('has no screen file outside the router map', () => {
    const onDisk = readdirSync(screensDir).filter(name => name.endsWith('.tsx')).sort()
    expect(onDisk).toEqual([...files.values()].map(name => `${name}.tsx`).sort())
  })
})
