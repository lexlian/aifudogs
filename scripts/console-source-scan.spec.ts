// SPDX-License-Identifier: Apache-2.0
/**
 * prove the raw-literal half of `verify:console-contract` can fail, and
 * that the shipped api.ts has only the two deliberate retired-path exceptions.
 */

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { disallowedAdminLiterals, rawAdminPathLiterals, stripComments } from './console-source-scan.ts'

const apiSource = readFileSync(
  new URL('../packages/console-app/src/lib/api.ts', import.meta.url),
  'utf8',
)
const allowed = [
  '/admin/api/admin/registry/groups',
  '/admin/api/admin/registry/groups/{id}',
]

describe('the raw admin-path literal scan', () => {
  it('ignores doc comments that name an admin path', () => {
    const source = '/** Read the policy (GET /admin/api/admin/guardrail). */\nconst x = 1\n// GET /admin/api/admin/keys\n'
    expect(rawAdminPathLiterals(source)).toEqual([])
    expect(stripComments('const url = "https://example.test/admin/api/admin/x"')).toContain('https://')
  })

  it('allows only the retired group paths in the shipped client', () => {
    expect(rawAdminPathLiterals(apiSource).sort()).toEqual([...allowed].sort())
    expect(disallowedAdminLiterals(apiSource, allowed)).toEqual([])
  })

  it('fails on a raw admin path literal that is not allowlisted', () => {
    const drifted = `${apiSource}\nconst x = request('/admin/api/admin/registry/bundle')\n`
    expect(disallowedAdminLiterals(drifted, allowed)).toEqual(['/admin/api/admin/registry/bundle'])
  })

  it('does not flag an OPERATIONS reference', () => {
    const source = 'return request(OPERATIONS.readRegistryBundle.path, { signal })'
    expect(rawAdminPathLiterals(source)).toEqual([])
  })
})
