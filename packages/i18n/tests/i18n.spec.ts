// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createTranslator,
  loadBundle,
  normalizeLocale,
  resolveAcceptLanguage,
  resolveLocale,
} from '@aifudogs/gateway-i18n'
import { createTranslatorSync } from '@aifudogs/gateway-i18n/sync'

/** The locale-driven bundle loader (; en + zh). */

describe('locale resolution', () => {
  it('normalizes regional and POSIX tags to English', () => {
    expect(normalizeLocale('en')).toBe('en')
    expect(normalizeLocale('en-US')).toBe('en')
    expect(normalizeLocale('en_US.UTF-8')).toBe('en')
    expect(normalizeLocale('fr-FR')).toBe(DEFAULT_LOCALE)
    expect(normalizeLocale(undefined)).toBe(DEFAULT_LOCALE)
  })

  it('normalizes Chinese regional and script tags to zh', () => {
    expect(normalizeLocale('zh')).toBe('zh')
    expect(normalizeLocale('zh-CN')).toBe('zh')
    expect(normalizeLocale('zh_Hans')).toBe('zh')
    expect(normalizeLocale('zh_CN.UTF-8')).toBe('zh')
  })

  it('reads the process locale from the environment', () => {
    expect(resolveLocale({ AIFUDOGS_LOCALE: 'en-GB' })).toBe('en')
    expect(resolveLocale({ LANG: 'fr_FR.UTF-8' })).toBe('en')
    expect(resolveLocale({})).toBe('en')
    expect(resolveLocale({ LANG: 'zh_CN.UTF-8' })).toBe('zh')
    expect(resolveLocale({ AIFUDOGS_LOCALE: 'zh-CN' })).toBe('zh')
  })

  it('honours Accept-Language q-values and falls back to English', () => {
    expect(resolveAcceptLanguage('fr-FR, fr;q=0.9, en;q=0.5')).toBe('en')
    expect(resolveAcceptLanguage('de-DE, de;q=0.9')).toBe('en')
    expect(resolveAcceptLanguage(undefined)).toBe('en')
    expect(resolveAcceptLanguage('')).toBe('en')
    expect(resolveAcceptLanguage('zh-CN')).toBe('zh')
    expect(resolveAcceptLanguage('en-US, zh;q=0.9')).toBe('en')
    expect(resolveAcceptLanguage('zh-CN, zh;q=0.9, en;q=0.5')).toBe('zh')
  })

  it('declares English and Simplified Chinese', () => {
    expect(SUPPORTED_LOCALES).toEqual(['en', 'zh'])
  })
})

describe('message bundles', () => {
  it('loads the English bundle and interpolates parameters', async () => {
    const bundle = await loadBundle('en')
    expect(bundle['cli.next']).toBe('next: {next}')
    const { t, locale } = await createTranslator('en')
    expect(locale).toBe('en')
    expect(t('cli.next', { next: 'aifudogs doctor' })).toBe('next: aifudogs doctor')
    expect(t('cli.version', { version: '0.1.0', node: 'v26' })).toBe('aifudogs 0.1.0 (node v26)')
  })

  it('loads the Chinese bundle and interpolates parameters', async () => {
    const bundle = await loadBundle('zh')
    expect(bundle['cli.next']).toBe('下一步：{next}')
    const { t, locale } = await createTranslator('zh')
    expect(locale).toBe('zh')
    expect(t('cli.next', { next: 'aifudogs doctor' })).toBe('下一步：aifudogs doctor')
    expect(t('error.unavailable')).toBe('身份或策略服务暂时不可用')
  })

  it('falls back to English for an unsupported locale instead of blanking the UI', async () => {
    const bundle = await loadBundle('xx' as never)
    expect(bundle['cli.doctor.ok']).toBe('doctor: ok')
    const translator = await createTranslator('fr')
    expect(translator.locale).toBe('en')
    expect(translator.t('cli.keys.none')).toBe('no keys')
  })

  it('returns the key when a translation is missing', async () => {
    const { t } = await createTranslator('en')
    expect(t('cli.does.not.exist')).toBe('cli.does.not.exist')
  })

  it('has a complete help message', async () => {
    const { t } = await createTranslator('en')
    const help = t('cli.help')
    expect(help).toContain('aifudogs serve')
    expect(help).toContain('aifudogs keys')
  })

  it('has a complete Chinese help message with unchanged commands and flags', async () => {
    const { t } = await createTranslator('zh')
    const help = t('cli.help')
    expect(help).toContain('用法：')
    expect(help).toContain('aifudogs serve')
    expect(help).toContain('aifudogs keys')
    expect(help).toContain('[--only data-plane|control-plane]')
    expect(help).toContain('--period YYYY-MM')
  })
})

describe('the synchronous browser translator', () => {
  it('resolves Chinese tags without awaiting a bundle', () => {
    const { locale, t } = createTranslatorSync('zh-CN')
    expect(locale).toBe('zh')
    expect(t('cli.next', { next: 'aifudogs doctor' })).toBe('下一步：aifudogs doctor')
  })

  it('falls back to English and still interpolates', () => {
    const { locale, t } = createTranslatorSync('fr-FR')
    expect(locale).toBe('en')
    expect(t('cli.next', { next: 'aifudogs doctor' })).toBe('next: aifudogs doctor')
    expect(t('cli.does.not.exist')).toBe('cli.does.not.exist')
  })
})
