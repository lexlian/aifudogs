// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { builtinGuardrailRules, loadGuardrailRules } from '../src/guardrail-rules.ts'
import { guardrailConfig } from '../src/config.ts'
import { StartupError } from '../src/diagnostics.ts'

/**
 * The operator rule pack.
 *
 * The properties that matter: a deployment can add a detector family, switch a
 * shipped rule off, or take over the pack — and every fault is a startup
 * failure that names the file, the field and what was expected, never a rule
 * that silently did not load.
 */

const directories: string[] = []

/** A config path inside a fresh temporary directory, plus its rule file. */
function workspace(): { configPath: string; write: (name: string, body: string) => string } {
  const directory = mkdtempSync(join(tmpdir(), 'aifudogs-rules-'))
  directories.push(directory)
  return {
    configPath: join(directory, 'gateway.config.yaml'),
    write: (name, body) => {
      const path = join(directory, name)
      writeFileSync(path, body)
      return path
    },
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** A rule file with one extra detector. */
const PACK = `schema: aifudogs.guardrail-rules/v1
rules:
  - id: credentials.employee-number
    category: credentials
    description: An internal employee number.
    pattern: '\\bEMP-\\d{6}\\b'
    dataClass: restricted
`

describe('the operator rule pack', () => {
  it('extends the shipped pack and reports the rule source', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK)
    const loaded = loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath)
    expect(loaded.source).toBe('file')
    expect(loaded.rules).toHaveLength(20)
    expect(loaded.rules.map(rule => rule.id)).toContain('pii.email')
    expect(loaded.rules.map(rule => rule.id)).toContain('credentials.employee-number')
    expect(loaded.fileRuleIds).toEqual(new Set(['credentials.employee-number']))
    expect(loaded.digest).not.toBe(builtinGuardrailRules().digest)
  })

  it('replaces the shipped pack when asked', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK)
    const loaded = loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'replace', disable: [] }, configPath)
    expect(loaded.rules.map(rule => rule.id)).toEqual(['credentials.employee-number'])
  })

  it('disables a shipped rule by id', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK)
    const loaded = loadGuardrailRules(
      { file: 'guardrail.rules.yaml', mode: 'extend', disable: ['pii.phone-nanp', 'pii.cn-mobile'] },
      configPath,
    )
    const ids = loaded.rules.map(rule => rule.id)
    expect(ids).not.toContain('pii.phone-nanp')
    expect(ids).not.toContain('pii.cn-mobile')
    expect(ids).toContain('pii.phone')
    expect(loaded.rules).toHaveLength(18)
  })

  it('refuses to redefine a shipped id without replace', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK.replace('credentials.employee-number', 'pii.email'))
    expect(() => loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath))
      .toThrow(/redefines a shipped detector/)
  })

  it('refuses a disable id that no rule declares', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK)
    expect(() => loadGuardrailRules(
      { file: 'guardrail.rules.yaml', mode: 'extend', disable: ['pii.typo'] },
      configPath,
    )).toThrow(/no rule in the merged pack declares/)
  })

  it('refuses an unsafe pattern and names the field in the file', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK.replace('\\bEMP-\\d{6}\\b', '(a+)+$'))
    try {
      loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath)
      expect.unreachable('the pack should not load')
    } catch (error) {
      const failure = error as StartupError
      expect(failure).toBeInstanceOf(StartupError)
      expect(failure.diagnostic.stage).toBe('guardrail')
      expect(failure.diagnostic.cause).toContain('rules[0].pattern')
      expect(failure.diagnostic.expected).toContain('linear pattern')
      expect(failure.diagnostic.path).toContain('guardrail.rules.yaml')
      expect(failure.diagnostic.resolvedConfig).toBe(configPath)
    }
  })

  it('refuses an unknown check name', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK.replace('    dataClass: restricted', '    checks: [mod97]'))
    expect(() => loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath))
      .toThrow(/not one this build implements/)
  })

  it('names the resolved path when the file is missing', () => {
    const { configPath, write } = workspace()
    write('other.yaml', '')
    try {
      loadGuardrailRules({ file: 'missing.yaml', mode: 'extend', disable: [] }, configPath)
      expect.unreachable('the pack should not load')
    } catch (error) {
      const failure = error as StartupError
      expect(failure.diagnostic.path).toContain('missing.yaml')
      expect(failure.diagnostic.next).toContain('create the file')
    }
  })

  it('reports unparseable YAML as a rule-file fault', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', 'rules: [ \n')
    expect(() => loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath))
      .toThrow(/not valid YAML/)
  })

  it('rejects an unknown document schema', () => {
    const { configPath, write } = workspace()
    write('guardrail.rules.yaml', PACK.replace('aifudogs.guardrail-rules/v1', 'aifudogs.guardrail-rules/v9'))
    expect(() => loadGuardrailRules({ file: 'guardrail.rules.yaml', mode: 'extend', disable: [] }, configPath))
      .toThrow(/unknown schema/)
  })
})

describe('the guardrail.rules configuration section', () => {
  it('defaults the merge mode to extend and the disable list to empty', () => {
    const resolved = guardrailConfig({ guardrail: { rules: { file: 'rules.yaml' } } }, '/tmp/gateway.config.yaml')
    expect(resolved?.rules).toEqual({ file: 'rules.yaml', mode: 'extend', disable: [] })
  })

  it('requires a file', () => {
    expect(() => guardrailConfig({ guardrail: { rules: {} } }, 'c')).toThrow(/must be a non-empty path/)
  })

  it('refuses an unknown merge mode', () => {
    expect(() => guardrailConfig(
      { guardrail: { rules: { file: 'rules.yaml', mode: 'merge' as never } } },
      'c',
    )).toThrow(/not one this build supports/)
  })

  it('refuses a malformed disable list', () => {
    expect(() => guardrailConfig(
      { guardrail: { rules: { file: 'rules.yaml', disable: ['Not An Id'] } } },
      'c',
    )).toThrow(/is not a rule id/)
  })
})
