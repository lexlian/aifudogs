// SPDX-License-Identifier: Apache-2.0
/**
 * gate: `SCREENS` owns screen identity.
 *
 * The router's cases, the `screens/*.tsx` files and the headless CDP sweep are
 * all checked against the manifest, so a manifest id cannot fall through to
 * `PendingScreen`, a renamed file cannot break a lazy chunk unnoticed, and the
 * nightly sweep cannot quietly stop visiting a shipped screen.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SCREENS } from '../src/lib/manifest.ts'

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8')

const router = read('../src/router.tsx')
const cdp = read('../../../tests/integration/console-browser.spec.ts')
const screensDir = fileURLToPath(new URL('../src/screens', import.meta.url))

const cases = [...router.matchAll(/case '([a-z][a-z-]*)':\s*return\s*<([A-Za-z]+)\s*\/>/g)]
  .map(match => ({ id: match[1]!, component: match[2]! }))

describe('screen identity derives from SCREENS', () => {
  it('pins the manifest to seventeen shipped screens', () => {
    expect(SCREENS).toHaveLength(17)
    expect(SCREENS.filter(screen => screen.status === 'pending')).toEqual([])
  })

  it('gives every manifest id exactly one router case, and no case is orphaned', () => {
    expect(cases.map(entry => entry.id).sort()).toEqual(SCREENS.map(screen => screen.id).sort())
    expect(cases).toHaveLength(17)
    expect(new Set(cases.map(entry => entry.component)).size).toBe(cases.length)
  })

  it('backs every router case with a screen file', () => {
    for (const entry of cases) {
      expect(existsSync(join(screensDir, `${entry.component}.tsx`)), `${entry.id} -> ${entry.component}.tsx`).toBe(true)
    }
    const files = readdirSync(screensDir).filter(name => name.endsWith('.tsx')).sort()
    const referenced = [...cases.map(entry => `${entry.component}.tsx`), 'PendingScreen.tsx'].sort()
    expect(files).toEqual(referenced)
  })

  it('derives the CDP sweep from the manifest instead of a second id list', () => {
    expect(cdp).toContain("import { SCREENS } from '../../packages/console-app/src/lib/manifest.ts'")
    expect(cdp).toContain('SCREENS.map(screen => [screen.id, screen.title] as const)')
    expect(cdp).not.toMatch(/\['overview',\s*'Overview'\]/)
    // The derived sweep still visits all seventeen screens.
    expect(SCREENS.map(screen => [screen.id, screen.title])).toHaveLength(17)
  })
})
