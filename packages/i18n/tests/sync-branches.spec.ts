// SPDX-License-Identifier: Apache-2.0
/**
 * The synchronous browser translator is the first-paint path of the console, so
 * its observable contract matters: a bundled tag resolves to its bundle, an
 * unknown or absent tag resolves to English, placeholders are substituted, and
 * a missing key renders the key itself rather than a blank label.
 */

import { describe, expect, it } from 'vitest'
import { createTranslatorSync, interpolate } from '@aifudogs/gateway-i18n/sync'

describe('the synchronous translator resolves locale tags', () => {
  it('defaults to the English bundle when the tag is omitted or undefined', () => {
    const implicit = createTranslatorSync()
    expect(implicit.locale).toBe('en')
    expect(implicit.t('cli.next', { next: 'aifudogs doctor' })).toBe('next: aifudogs doctor')

    const explicit = createTranslatorSync(undefined as unknown as string)
    expect(explicit.locale).toBe('en')
    expect(explicit.t('cli.doctor.ok')).toBe('doctor: ok')
  })

  it('resolves Chinese regional, script and POSIX tags, including case variants', () => {
    for (const tag of ['zh', 'ZH', 'zh-CN', 'zh_Hans', 'zh_CN.UTF-8', ' zh-CN', ' zh ', 'zh-CN;foo']) {
      const translator = createTranslatorSync(tag)
      expect(translator.locale, tag).toBe('zh')
      expect(translator.t('cli.next', { next: 'aifudogs doctor' }), tag)
        .toBe('下一步：aifudogs doctor')
      expect(translator.t('error.unavailable'), tag).toBe('身份或策略服务暂时不可用')
    }
  })

  it('falls back to English for tags with no bundle instead of blanking the UI', () => {
    for (const tag of ['en', 'en-US', 'en_US.UTF-8', 'fr-FR', 'xx', '', 'de-DE;q=0.9']) {
      const translator = createTranslatorSync(tag)
      expect(translator.locale, tag).toBe('en')
      expect(translator.t('cli.next', { next: 'aifudogs doctor' }), tag)
        .toBe('next: aifudogs doctor')
      expect(translator.t('cli.keys.none'), tag).toBe('no keys')
    }
  })

  it('returns the key itself when the bundle has no such message', () => {
    const en = createTranslatorSync('en')
    const zh = createTranslatorSync('zh')
    expect(en.t('cli.does.not.exist')).toBe('cli.does.not.exist')
    expect(zh.t('cli.does.not.exist')).toBe('cli.does.not.exist')
    expect(en.t('cli.does.not.exist', { next: 'ignored' })).toBe('cli.does.not.exist')
  })
})

describe('the synchronous placeholder substitution', () => {
  it('leaves the text untouched without parameters', () => {
    expect(interpolate('doctor: ok')).toBe('doctor: ok')
    expect(createTranslatorSync('en').t('cli.doctor.ok')).toBe('doctor: ok')
  })

  it('substitutes every declared placeholder, including numeric values', () => {
    expect(interpolate('a {one} b {two}', { one: 1, two: '2' })).toBe('a 1 b 2')
    expect(interpolate('a {one} b {two}', { one: 1 })).toBe('a 1 b {two}')
  })

  it('keeps a placeholder intact when its value is undefined', () => {
    expect(interpolate('next: {next}', { next: undefined as unknown as string }))
      .toBe('next: {next}')
    expect(interpolate('{dotted.name}', { 'dotted.name': 'replaced' })).toBe('replaced')
  })

  it('substitutes through the translator, in either locale', () => {
    expect(createTranslatorSync('en').t('cli.version', { version: '0.1.0', node: 'v26' }))
      .toBe('aifudogs 0.1.0 (node v26)')
    expect(createTranslatorSync('zh').t('cli.version', { version: '0.1.0', node: 'v26' }))
      .toBe('aifudogs 0.1.0 (node v26)')
  })
})
