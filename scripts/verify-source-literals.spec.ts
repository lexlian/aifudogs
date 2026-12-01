// SPDX-License-Identifier: Apache-2.0
/**
 * Gate proofs for `verify:source-literals`. The manifest is data, so every
 * failure mode is exercised with in-memory sources: a gate nobody has seen
 * fail may be a no-op (a gate nobody has seen fail may be a no-op).
 */

import { describe, expect, it } from 'vitest'
import {
  checkLiterals,
  globToRegExp,
  type LiteralEntry,
  type SourceFile,
} from './verify-source-literals.ts'

const OWNER = 'packages/cli/src/config.ts'

function entry(overrides: Partial<LiteralEntry> = {}): LiteralEntry {
  return {
    id: 'control-port',
    pattern: '9080',
    scope: ['packages/*/src/**/*.ts'],
    allow: [OWNER],
    owner: OWNER,
    reason: 'one home for the default control port',
    ...overrides,
  }
}

function file(path: string, content: string): SourceFile {
  return { path, content }
}

describe('the scope glob', () => {
  it('matches nested src files but not lib or sibling packages at the wrong depth', () => {
    const scope = globToRegExp('packages/*/src/**/*.ts')
    expect(scope.test('packages/http/src/routes/chat.ts')).toBe(true)
    expect(scope.test('packages/http/src/observability.ts')).toBe(true)
    expect(scope.test('packages/http/lib/routes/chat.ts')).toBe(false)
    expect(scope.test('packages/src/chat.ts')).toBe(false)
  })
})

describe('the fingerprint scan', () => {
  it('passes when the literal only appears in its allowed owner', () => {
    const result = checkLiterals(
      { entries: [entry()] },
      [file(OWNER, 'port: 9080')],
    )
    expect(result).toEqual({ problems: [], warnings: [] })
  })

  it('fails when a second file carries the literal, naming the file and entry', () => {
    const result = checkLiterals(
      { entries: [entry()] },
      [file(OWNER, 'port: 9080'), file('packages/http/src/routes/chat.ts', 'const port = 9080')],
    )
    expect(result.problems).toHaveLength(1)
    expect(result.problems[0]).toContain('packages/http/src/routes/chat.ts')
    expect(result.problems[0]).toContain('control-port')
  })

  it('does not count a commented occurrence', () => {
    const result = checkLiterals(
      { entries: [entry()] },
      [file(OWNER, 'port: 9080'), file('packages/http/src/chat.ts', '// port 9080 is the default\nconst x = 1')],
    )
    expect(result.problems).toEqual([])
  })

  it('supports regex patterns', () => {
    const result = checkLiterals(
      { entries: [entry({ id: 'hot-log', pattern: 'console\\.log\\(', mode: 'regex', owner: null, allow: [] })] },
      [file('packages/http/src/chat.ts', 'console.log("hot path")')],
    )
    expect(result.problems).toHaveLength(1)
  })

  it('reports a non-strict hit as a warning, not a failure', () => {
    const result = checkLiterals(
      { entries: [entry({ strict: false })] },
      [file(OWNER, 'port: 9080'), file('packages/http/src/chat.ts', '9080')],
    )
    expect(result.problems).toEqual([])
    expect(result.warnings).toHaveLength(1)
  })

  it('skips a parked entry entirely', () => {
    const result = checkLiterals(
      { entries: [entry({ enabled: false })] },
      [file(OWNER, 'port: 9080'), file('packages/http/src/chat.ts', '9080')],
    )
    expect(result).toEqual({ problems: [], warnings: [] })
  })
})

describe('the manifest itself', () => {
  const owner = file(OWNER, 'port: 9080')

  it('refuses a duplicate id', () => {
    const result = checkLiterals({ entries: [entry(), entry()] }, [owner])
    expect(result.problems.some(problem => problem.includes('more than once'))).toBe(true)
  })

  it('refuses an owner that is not in the allowlist', () => {
    const result = checkLiterals({ entries: [entry({ allow: [] })] }, [owner])
    expect(result.problems.some(problem => problem.includes('is not in allow'))).toBe(true)
  })

  it('refuses a stale allow path', () => {
    const result = checkLiterals({ entries: [entry()] }, [])
    expect(result.problems.some(problem => problem.includes('does not exist'))).toBe(true)
  })

  it('refuses a missing reason or scope', () => {
    const result = checkLiterals({ entries: [entry({ reason: '' }), entry({ id: 'x', scope: [] })] }, [owner])
    expect(result.problems.some(problem => problem.includes('no reason'))).toBe(true)
    expect(result.problems.some(problem => problem.includes('no scope'))).toBe(true)
  })

  it('refuses an uncompilable regex', () => {
    const result = checkLiterals({ entries: [entry({ mode: 'regex', pattern: '(' })] }, [owner])
    expect(result.problems.some(problem => problem.includes('bad regex pattern'))).toBe(true)
  })
})
