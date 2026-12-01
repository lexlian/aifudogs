// SPDX-License-Identifier: Apache-2.0
/**
 * gate: one `SEARCH_KEYS` table owns the screen URL state.
 *
 * `router.tsx` derives `ScreenSearch`, `validateSearch` and the read/write
 * helpers from the tuple. These checks fail when a key is added to one of
 * them by hand, when a deep link names a key the validator would strip, and
 * when a screen rebuilds the URL with its own `...previous` spread.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SEARCH_KEYS, validateScreenSearch } from '../src/router.tsx'

const src = fileURLToPath(new URL('../src', import.meta.url))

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

function relative(file: string): string {
  return file.slice(src.length - 3)
}

/** The keys of a literal search object inside `search={{ … }}` or `searchFor({ … })`. */
function literalSearchKeys(source: string): string[] {
  const keys: string[] = []
  // A key starts a line or follows `{`/`,`; a ternary's `undefined :` is not
  // one (Audit builds its search object with inline ternaries).
  const keysIn = (body: string): void => {
    for (const key of body.matchAll(/(?:^|[{,]\s*)([A-Za-z][\w]*)\s*:/gm)) keys.push(key[1]!)
  }
  for (const match of source.matchAll(/search=\{\{([^}]*)\}\}/g)) keysIn(match[1] ?? '')
  for (const match of source.matchAll(/searchFor\(\{([^}]*)\}\)/g)) keysIn(match[1] ?? '')
  return keys
}

describe('one search-key table', () => {
  it('declares every key once, in the tuple', () => {
    expect(SEARCH_KEYS).toHaveLength(23)
    expect(new Set(SEARCH_KEYS).size).toBe(SEARCH_KEYS.length)
  })

  it('keeps every declared key through validateSearch', () => {
    for (const key of SEARCH_KEYS) {
      expect(validateScreenSearch({ [key]: 'value' }), key).toEqual({ [key]: 'value' })
    }
  })

  it('drops a value that is not a string instead of forwarding it', () => {
    expect(validateScreenSearch({ q: 1, tab: null, offset: '2' })).toEqual({ offset: '2' })
  })

  it('names only declared keys in a deep link', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      for (const key of literalSearchKeys(readFileSync(file, 'utf8'))) {
        if (!(SEARCH_KEYS as readonly string[]).includes(key)) offenders.push(`${relative(file)} -> ${key}`)
      }
    }
    expect(offenders).toEqual([])
  })

  it('spreads the previous search only in the helper', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      const code = readFileSync(file, 'utf8')
      if (/search:\s*\(?\s*previous/.test(code)) offenders.push(relative(file))
    }
    expect(offenders).toEqual(['src/router.tsx'])
    expect(readFileSync(join(src, 'router.tsx'), 'utf8')).toContain('{ ...previous }')
  })

  it('reads the route search only through useScreenSearch', () => {
    const offenders: string[] = []
    for (const file of sources(src)) {
      if (readFileSync(file, 'utf8').includes('useSearch(')) offenders.push(relative(file))
    }
    expect(offenders).toEqual(['src/router.tsx'])
  })
})
