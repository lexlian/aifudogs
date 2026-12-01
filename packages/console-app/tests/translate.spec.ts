// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import { createTranslate, interpolate } from '../src/lib/translate.ts'

describe('the console translator', () => {
  it('substitutes named placeholders and leaves unknown ones literal', () => {
    expect(interpolate('{n} issued for {subject}', { n: 3, subject: 'key_1' })).toBe('3 issued for key_1')
    expect(interpolate('{n} issued', {})).toBe('{n} issued')
    expect(interpolate('no placeholders')).toBe('no placeholders')
  })

  it('resolves stable console keys in both locales', () => {
    const en = createTranslate('en')
    const zh = createTranslate('zh')
    expect(en('console.screen.gatewayBundleConfig.title')).toBe('Gateway bundle')
    expect(zh('console.screen.gatewayBundleConfig.title')).toBe('网关配置包')
    expect(zh('console.component.pulsestrip.nRecords', { n: 12 })).toBe('12 条记录')
  })

  it('returns the key itself when it is missing', () => {
    expect(createTranslate('zh')('console.does.not.exist')).toBe('console.does.not.exist')
    expect(createTranslate('en')('console.does.not.exist')).toBe('console.does.not.exist')
  })
})
