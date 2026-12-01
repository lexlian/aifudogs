// SPDX-License-Identifier: Apache-2.0
/**
 * The zh dictionary covers every name the shell renders.
 *
 * Screen titles and rail groups come from `SCREENS[].titleKey` and
 * `groupKey`. Every key must resolve in both bundles, and a provided zh
 * translation must differ from its English source. A renamed screen without a
 * key would render the key itself under both locales.
 */
import { describe, expect, it } from 'vitest'
import { SCREENS, railGroups } from '../src/lib/manifest.ts'
import { createTranslate } from '../src/lib/translate.ts'
import en from '../../i18n/src/locales/en.ts'
import zh from '../../i18n/src/locales/zh.ts'

const enTranslator = createTranslate('en')
const zhTranslator = createTranslate('zh')
const translated = (key: string): boolean => {
  const source = enTranslator(key)
  const value = zhTranslator(key)
  return value !== key && source !== key && value !== source
}

describe('the console dictionary covers the shell vocabulary', () => {
  it('has an en and zh entry for every screen title', () => {
    const missing = SCREENS.map(screen => screen.titleKey).filter(key => !translated(key))
    expect(missing).toEqual([])
  })

  it('has an en and zh entry for every rail group', () => {
    const groups = railGroups(SCREENS).map(group => group.key)
    expect(groups.filter(key => !translated(key))).toEqual([])
  })

  it('never translates a key to nothing', () => {
    const empty = [...Object.entries(en), ...Object.entries(zh)]
      .filter(([, value]) => value.trim().length === 0).map(([key]) => key)
    expect(empty).toEqual([])
  })

  it('ships the same key set in both bundles', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  })
})
