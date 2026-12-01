// SPDX-License-Identifier: Apache-2.0
/**
 * Every locale is a view of the same key catalogue. This gate is deliberately
 * driven by the English bundle's keys rather than a fixed count, so keys added
 * later (for example the console `console.*` catalogue) are covered too.
 */

import { describe, expect, it } from 'vitest'
import en from '../src/locales/en.ts'
import zh from '../src/locales/zh.ts'

const PLACEHOLDER = /\{([A-Za-z0-9_.]+)\}/g

/** The sorted set of `{name}` placeholders in a message. */
function placeholders(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map(match => match[1] ?? '').sort()
}

const keys = Object.keys(en) as (keyof typeof en)[]

describe('the Chinese bundle has parity with English', () => {
  it('has no orphan or missing keys', () => {
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  // One case for the whole catalogue: a per-key `it.each` registered ~1,900
  // cases and hid later offenders behind the first failure. Collect them all
  // and report every offending key with its exact mismatch instead.
  it('keeps every key non-empty with identical placeholders', () => {
    const problems: Record<string, string> = {}
    for (const key of keys) {
      const english = en[key]
      const chinese = zh[key]
      if (typeof chinese !== 'string') {
        problems[key] = 'zh value is not a string'
        continue
      }
      if (chinese.length === 0) {
        problems[key] = 'zh value is empty'
        continue
      }
      const enPlaceholders = placeholders(english)
      const zhPlaceholders = placeholders(chinese)
      if (enPlaceholders.length !== zhPlaceholders.length ||
          enPlaceholders.some((name, index) => name !== zhPlaceholders[index])) {
        problems[key] = `placeholders: en=${JSON.stringify(enPlaceholders)} zh=${JSON.stringify(zhPlaceholders)}`
      }
    }
    expect(problems, 'every zh message must be non-empty and keep the same {placeholders} as en').toEqual({})
  })
})
