// SPDX-License-Identifier: Apache-2.0
/**
 * Doctor check identity has one home (the `DOCTOR_CHECKS` table).
 *
 * The table's i18n keys must be the keys the English bundle defines and the
 * names the doctor JSON test pins. A fourth status value is a defect: the
 * renderer fails instead of quietly painting another red mark.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { initI18n, t } from '@aifudogs/gateway-i18n'
import { DOCTOR_CHECKS, DOCTOR_STATUSES, doctorMark } from '../src/doctor.ts'

const srcDir = fileURLToPath(new URL('../src/', import.meta.url))
const root = fileURLToPath(new URL('../../../', import.meta.url))
const doctorPath = join(srcDir, 'doctor.ts')
const enPath = join(root, 'packages/i18n/src/locales/en.ts')
const cliSpecPath = join(srcDir, '../tests/cli.spec.ts')
const schemaPath = join(root, 'docs/schemas/doctor.json')

beforeAll(async () => { await initI18n('en') })

/** The i18n keys declared in the one table. */
function tableKeys(): string[] {
  return [...readFileSync(doctorPath, 'utf8').matchAll(/key:\s*'(cli\.doctor\.check\.[a-z]+)'/g)]
    .map(match => match[1]!)
}

/** The messages the English bundle defines, in declaration order. */
function bundle(): ReadonlyArray<readonly [string, string]> {
  return [...readFileSync(enPath, 'utf8').matchAll(/'(cli\.doctor\.check\.[a-z]+)':\s*'([^']*)'/g)]
    .map(match => [match[1]!, match[2]!] as const)
}

/** The names pinned by the doctor JSON test (cli.spec.ts:225). */
function pinnedNames(): string[] {
  const source = readFileSync(cliSpecPath, 'utf8')
  const match = source.match(/report\.checks\.map\(check => check\.name\)\)\.toEqual\(\[([^\]]+)\]\)/)
  expect(match, 'cli.spec.ts no longer pins the doctor check names').not.toBeNull()
  const all = [...match![1]!.matchAll(/'([^']+)'/g)].map(entry => entry[1]!)
  // Live checks (the gateway bundle and `price-source`) are appended outside
  // DOCTOR_CHECKS because they have no static i18n key — they probe a running
  // plane. The table contract pins the table-backed rows, so filter those out.
  const tableNames = new Set(bundle().map(([, message]) => message))
  return all.filter(name => tableNames.has(name))
}

describe('one doctor table', () => {
  it('uses exactly the check keys defined in en.ts, in the same order', () => {
    expect(tableKeys()).toEqual(bundle().map(([key]) => key))
    expect(Object.keys(DOCTOR_CHECKS)).toHaveLength(tableKeys().length)
  })

  it('renders the table keys as the names pinned in cli.spec.ts:225', () => {
    const byKey = new Map(bundle())
    const names = tableKeys().map(key => byKey.get(key))
    expect(names).toEqual(pinnedNames())
    // The rendering path reads the table, not a second list of names.
    expect(Object.values(DOCTOR_CHECKS).map(row => t(row.key))).toEqual(pinnedNames())
  })

  it('keeps each check key in the table only — no t() call sites carry one', () => {
    const source = readFileSync(doctorPath, 'utf8')
    expect(source.match(/cli\.doctor\.check\./g) ?? []).toHaveLength(tableKeys().length)
    expect(source.match(/t\('cli\.doctor\.check\./g) ?? []).toHaveLength(0)
  })

  it('fails on an unknown status instead of rendering the failure glyph', () => {
    expect(doctorMark('ok')).toBe('✓')
    expect(doctorMark('warn')).toBe('!')
    expect(doctorMark('fail')).toBe('✗')
    expect(() => doctorMark('okay')).toThrow(/unknown doctor status: okay/)
  })

  it('keeps the status vocabulary in the table and the doctor schema in step', () => {
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
      properties: { checks: { items: { properties: { status: { enum: string[] } } } } }
    }
    expect([...DOCTOR_STATUSES]).toEqual(schema.properties.checks.items.properties.status.enum)
  })
})
